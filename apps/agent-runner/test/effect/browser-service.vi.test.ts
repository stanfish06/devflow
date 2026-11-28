import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Exit, Stream } from 'effect'

import { DEFAULT_BROWSER_VIEWPORT } from '@/browser/browser-launcher'
import type { BrowserBridge, NetworkBridge } from '@/browser/network-bridge'
import type { SessionSandbox } from '@/devflow/agent-sandbox'
import { BrowserSandboxUnavailableError, BrowserTaskUnknownError } from '@/effects/services/browser/browser.errors'
import { makeBrowserService } from '@/effects/services/browser/browser.layer'
import type { BrowserService } from '@/effects/services/browser/browser.service'

import { makeFakeBrowserLauncher } from '../mocks/browser.mock'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const OTHER_TASK_ID = '0196a7b2-5c1e-7000-8000-00000000c3d4'
const NO_TROUBLE = { consoleErrors: 0, failedRequests: 0 }

const withHome = <A, E>(use: (home: string) => Effect.Effect<A, E>) =>
	Effect.acquireUseRelease(
		Effect.promise(() => mkdtemp(join(tmpdir(), 'browser-service-'))),
		use,
		(home) => Effect.promise(() => rm(home, { recursive: true, force: true })),
	)

/**
 * A bridge that connects `none` directly and gives every other sandbox a recorded fake proxy, or
 * the error in `unavailable`.
 */
function makeFakeBridge(unavailable?: string) {
	const opened: Array<{ readonly taskId: string; readonly sandbox: SessionSandbox; closed: boolean }> = []
	const bridge: NetworkBridge = {
		forTask: (task) => {
			if (task.sandbox === 'none') return Effect.succeed(null)
			if (unavailable !== undefined) {
				return Effect.fail(
					new BrowserSandboxUnavailableError({ taskId: task.id, sandbox: task.sandbox, reason: unavailable }),
				)
			}
			const record = { taskId: task.id, sandbox: task.sandbox, closed: false }
			opened.push(record)
			return Effect.succeed<BrowserBridge>({
				proxy: { server: `socks5://127.0.0.1:${1080 + opened.length}`, bypass: '<-loopback>' },
				close: async () => {
					record.closed = true
				},
			})
		},
	}
	return { bridge, opened }
}

const makeService = (
	home: string,
	sandboxes: Record<string, SessionSandbox> = { [TASK_ID]: 'none', [OTHER_TASK_ID]: 'none' },
	fakeBridge = makeFakeBridge(),
) => {
	const fake = makeFakeBrowserLauncher()
	return makeBrowserService({
		launcher: fake.launcher,
		home,
		taskSandbox: (taskId) => {
			const sandbox = sandboxes[taskId]
			return sandbox === undefined
				? Effect.fail(new BrowserTaskUnknownError({ taskId }))
				: Effect.succeed(sandbox)
		},
		bridge: fakeBridge.bridge,
	}).pipe(Effect.map((service) => ({ service, fake, bridges: fakeBridge.opened })))
}

describe('BrowserService', () => {
	it.live('is stopped until started, and start launches one browser in the task profile', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })

				const status = yield* service.start(TASK_ID)
				expect(status).toEqual({
					state: 'running',
					url: 'about:blank',
					title: '',
					driver: { kind: 'idle' },
					diagnostics: NO_TROUBLE,
				})
				expect(fake.installs()).toBe(1)
				expect(fake.launches).toHaveLength(1)
				expect(fake.launches[0]?.profileDir).toBe(join(home, 'browser', TASK_ID, 'profile'))
				expect(fake.launches[0]?.options).toEqual({
					proxy: null,
					viewport: DEFAULT_BROWSER_VIEWPORT,
					ignoreHTTPSErrors: true,
				})
				// The profile directory exists before Chromium starts with it.
				expect(
					(yield* Effect.promise(() => stat(join(home, 'browser', TASK_ID, 'profile')))).isDirectory(),
				).toBe(true)
			}).pipe(Effect.scoped),
		),
	)

	it.live('start is idempotent: a running browser reports its page and launches nothing', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				const page = fake.launches[0]?.page
				if (!page) throw new Error('no launch')
				page.currentUrl = 'http://localhost:5173/'
				page.currentTitle = 'Vite App'

				const [first, second] = yield* Effect.all([service.start(TASK_ID), service.start(TASK_ID)], {
					concurrency: 'unbounded',
				})
				expect(first).toEqual({
					state: 'running',
					url: 'http://localhost:5173/',
					title: 'Vite App',
					driver: { kind: 'idle' },
					diagnostics: NO_TROUBLE,
				})
				expect(second).toEqual(first)
				expect(fake.launches).toHaveLength(1)
			}).pipe(Effect.scoped),
		),
	)

	it.live('concurrent first starts share one launch', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* Effect.all([service.start(TASK_ID), service.start(TASK_ID), service.start(TASK_ID)], {
					concurrency: 'unbounded',
				})
				expect(fake.launches).toHaveLength(1)
			}).pipe(Effect.scoped),
		),
	)

	it.live('each task gets its own browser and profile', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				yield* service.start(OTHER_TASK_ID)
				expect(fake.launches.map((launch) => launch.profileDir)).toEqual([
					join(home, 'browser', TASK_ID, 'profile'),
					join(home, 'browser', OTHER_TASK_ID, 'profile'),
				])
				yield* service.stop(TASK_ID)
				expect((yield* service.status(OTHER_TASK_ID)).state).toBe('running')
			}).pipe(Effect.scoped),
		),
	)

	it.live('stop closes the browser, and stopping a stopped browser does nothing', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.stop(TASK_ID)
				yield* service.start(TASK_ID)
				yield* service.stop(TASK_ID)
				expect(fake.launches[0]?.closed).toBe(true)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })
				yield* service.stop(TASK_ID)

				// The next start launches a fresh Chromium on the same profile.
				yield* service.start(TASK_ID)
				expect(fake.launches).toHaveLength(2)
				expect(fake.launches[1]?.profileDir).toBe(fake.launches[0]?.profileDir)
			}).pipe(Effect.scoped),
		),
	)

	it.live('page fails with "not running" until the browser starts', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service } = yield* makeService(home)
				const before = yield* Effect.flip(service.page(TASK_ID))
				expect(before._tag).toBe('BrowserNotRunningError')
				expect(before.message).toBe('The task browser is not running. Call browser_start.')

				yield* service.start(TASK_ID)
				const page = yield* service.page(TASK_ID)
				expect(page.url()).toBe('about:blank')

				yield* service.stop(TASK_ID)
				expect((yield* Effect.flip(service.page(TASK_ID)))._tag).toBe('BrowserNotRunningError')
			}).pipe(Effect.scoped),
		),
	)

	it.live("launches a sandboxed task's browser through its bridge, and closes the bridge with the browser", () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake, bridges } = yield* makeService(home, {
					[TASK_ID]: 'docker',
					[OTHER_TASK_ID]: 'vm-task',
				})
				yield* service.start(TASK_ID)
				expect(fake.launches[0]?.options.proxy).toEqual({
					server: 'socks5://127.0.0.1:1081',
					bypass: '<-loopback>',
				})
				expect(bridges).toEqual([{ taskId: TASK_ID, sandbox: 'docker', closed: false }])
				// A running browser keeps its bridge; start opens no second one.
				yield* service.start(TASK_ID)
				expect(bridges).toHaveLength(1)

				yield* service.stop(TASK_ID)
				expect(bridges[0]?.closed).toBe(true)

				// A crash releases the bridge too.
				yield* service.start(OTHER_TASK_ID)
				expect(bridges[1]).toMatchObject({ taskId: OTHER_TASK_ID, sandbox: 'vm-task', closed: false })
				fake.launches[1]?.crash()
				expect(bridges[1]?.closed).toBe(true)
			}).pipe(Effect.scoped),
		),
	)

	it.live('closes the bridge when Chromium fails to launch', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake, bridges } = yield* makeService(home, { [TASK_ID]: 'vm-shared' })
				fake.failNextLaunch(new Error('Failed to launch the browser process.'))
				expect((yield* Effect.flip(service.start(TASK_ID)))._tag).toBe('BrowserLaunchError')
				expect(bridges).toEqual([{ taskId: TASK_ID, sandbox: 'vm-shared', closed: true }])
			}).pipe(Effect.scoped),
		),
	)

	it.live('a sandbox the bridge cannot reach fails the start with its reason, without launching', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const reason = 'Start the agent in this task first; the Docker sandbox has no running container.'
				const { service, fake } = yield* makeService(home, { [TASK_ID]: 'docker' }, makeFakeBridge(reason))
				const error = yield* Effect.flip(service.start(TASK_ID))
				expect(error._tag).toBe('BrowserSandboxUnavailableError')
				expect(error.message).toBe(reason)
				expect(fake.installs()).toBe(0)
				expect(fake.launches).toHaveLength(0)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })
			}).pipe(Effect.scoped),
		),
	)

	it.live('a task that has not synced cannot start a browser', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service } = yield* makeService(home, {})
				expect((yield* Effect.flip(service.start(TASK_ID)))._tag).toBe('BrowserTaskUnknownError')
			}).pipe(Effect.scoped),
		),
	)

	it.live('a failed launch leaves the browser stopped and reports Chromium stderr', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				fake.failNextLaunch(
					new Error(
						[
							'browserType.launchPersistentContext: Failed to launch the browser process.',
							'Browser logs:',
							'<launching> /browsers/chromium-1255/chrome --no-sandbox --user-data-dir=/profile',
							'[pid=1][err] chrome: error while loading shared libraries: libatk-1.0.so.0: cannot open shared object file',
							'Call log:',
							'  - <launching> /browsers/chromium-1255/chrome',
						].join('\n'),
					),
				)
				const error = yield* Effect.flip(service.start(TASK_ID))
				expect(error._tag).toBe('BrowserLaunchError')
				expect(error.message).toBe(
					[
						'Could not start Chromium for the task browser: browserType.launchPersistentContext: Failed to launch the browser process.',
						'chrome: error while loading shared libraries: libatk-1.0.so.0: cannot open shared object file',
					].join('\n'),
				)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })

				// The next start tries again.
				yield* service.start(TASK_ID)
				expect((yield* service.status(TASK_ID)).state).toBe('running')
			}).pipe(Effect.scoped),
		),
	)

	it.live('a browser that exits on its own reads as stopped', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				fake.launches[0]?.crash()
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })
				expect((yield* Effect.flip(service.page(TASK_ID)))._tag).toBe('BrowserNotRunningError')
			}).pipe(Effect.scoped),
		),
	)

	it.live('stopAll closes every browser, and closing the scope does too', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { fake, stopped } = yield* Effect.gen(function* () {
					const { service, fake } = yield* makeService(home)
					yield* service.start(TASK_ID)
					yield* service.start(OTHER_TASK_ID)
					yield* service.stopAll
					const stopped = fake.launches.map((launch) => launch.closed)
					yield* service.start(TASK_ID)
					return { fake, stopped }
				}).pipe(Effect.scoped)
				expect(stopped).toEqual([true, true])
				// The browser started after stopAll is closed by the layer's finalizer.
				expect(fake.launches[2]?.closed).toBe(true)
			}),
		),
	)

	it.live('rejects task ids that would escape the browser directory', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home, { '../escape': 'none' })
				const exit = yield* Effect.exit(service.start('../escape'))
				expect(Exit.isFailure(exit)).toBe(true)
				expect(fake.launches).toHaveLength(0)
				expect(yield* service.status('../escape')).toEqual({ state: 'stopped' })
			}).pipe(Effect.scoped),
		),
	)
})

/** Every event the service publishes from now on; a short wait lets the subscription open. */
const collectEvents = (service: BrowserService['Service']) =>
	Effect.gen(function* () {
		const events: BrowserEvent[] = []
		yield* service.events.pipe(
			Stream.runForEach((event) => Effect.sync(() => events.push(event))),
			Effect.forkScoped,
		)
		yield* settle
		return events
	})
const settle = Effect.sleep('20 millis')
const statuses = (events: ReadonlyArray<BrowserEvent>) =>
	events.flatMap((event) => (event.type === 'status' ? [event.status] : []))

describe('BrowserService events', () => {
	it.live('publishes starting, then running with the page, then stopped', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				yield* service.start(TASK_ID)
				yield* service.stop(TASK_ID)
				yield* settle
				expect(statuses(events)).toEqual([
					{ state: 'starting' },
					{
						state: 'running',
						url: 'about:blank',
						title: '',
						driver: { kind: 'idle' },
						diagnostics: NO_TROUBLE,
					},
					{ state: 'stopped' },
				])
				expect(events.every((event) => event.taskId === TASK_ID)).toBe(true)
			}).pipe(Effect.scoped),
		),
	)

	it.live('streams screencast frames numbered per task, and ends the screencast with the browser', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				const page = fake.launches[0]?.page
				if (!page) throw new Error('no launch')
				expect(page.screencastStarts).toBe(1)

				page.paint({ jpegBase64: 'first', width: 1280, height: 800 })
				page.paint({ jpegBase64: 'second', width: 1280, height: 800 })
				yield* service.stop(TASK_ID)
				page.paint({ jpegBase64: 'after stop', width: 1280, height: 800 })
				yield* settle

				expect(events.filter((event) => event.type === 'frame')).toEqual([
					{ type: 'frame', taskId: TASK_ID, jpegBase64: 'first', width: 1280, height: 800, seq: 0 },
					{ type: 'frame', taskId: TASK_ID, jpegBase64: 'second', width: 1280, height: 800, seq: 1 },
				])
				expect(page.screencastSink).toBeNull()
			}).pipe(Effect.scoped),
		),
	)

	it.live('publishes the new page after the browser navigates, however it navigated', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				fake.launches[0]?.page.navigateTo('http://localhost:5173/signup', 'Sign up')
				yield* settle
				expect(statuses(events).at(-1)).toEqual({
					state: 'running',
					url: 'http://localhost:5173/signup',
					title: 'Sign up',
					driver: { kind: 'idle' },
					diagnostics: NO_TROUBLE,
				})
			}).pipe(Effect.scoped),
		),
	)

	it.live("publishes the page's console errors and failed requests, at most once per interval", () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				const page = fake.launches[0]?.page
				if (!page) throw new Error('no launch')
				for (let index = 0; index < 20; index += 1) {
					page.diagnostics.recordConsole({ level: 'error', text: `boom ${index}` })
				}
				page.diagnostics.recordConsole({ level: 'warning', text: 'deprecated' })
				page.diagnostics.recordRequest({
					method: 'GET',
					url: 'http://localhost:5173/api/me',
					resourceType: 'fetch',
					status: 500,
					failure: null,
				})
				yield* Effect.sleep('400 millis')
				const trouble = { consoleErrors: 20, failedRequests: 1 }
				const running = statuses(events).filter((status) => status.state === 'running')
				// The start, then one status for the whole burst.
				expect(running.map((status) => status.diagnostics)).toEqual([NO_TROUBLE, trouble])
				expect((yield* service.status(TASK_ID)).diagnostics).toEqual(trouble)

				// A new document starts the counts again.
				page.diagnostics.recordNavigation('http://localhost:5173/next')
				yield* Effect.sleep('400 millis')
				expect(statuses(events).at(-1)?.diagnostics).toEqual(NO_TROUBLE)
			}).pipe(Effect.scoped),
		),
	)

	it.live('a failed start publishes the stopped status with its reason', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const reason = 'Start the agent in this task first; the Docker sandbox has no running container.'
				const { service, fake } = yield* makeService(
					home,
					{ [TASK_ID]: 'docker', [OTHER_TASK_ID]: 'none' },
					makeFakeBridge(reason),
				)
				const events = yield* collectEvents(service)
				yield* Effect.flip(service.start(TASK_ID))
				// A task that has not synced fails before anything starts.
				yield* Effect.flip(service.start('0196a7b2-5c1e-7000-8000-00000000e5f6'))
				fake.failNextLaunch(new Error('Failed to launch the browser process.'))
				yield* Effect.flip(service.start(OTHER_TASK_ID))
				yield* settle
				expect(events).toEqual([
					{ type: 'status', taskId: TASK_ID, status: { state: 'starting' } },
					{ type: 'status', taskId: TASK_ID, status: { state: 'stopped', error: reason } },
					{
						type: 'status',
						taskId: '0196a7b2-5c1e-7000-8000-00000000e5f6',
						status: {
							state: 'stopped',
							error: 'Task 0196a7b2-5c1e-7000-8000-00000000e5f6 has not synced to this host yet, so its browser cannot start. Try again shortly.',
						},
					},
					{ type: 'status', taskId: OTHER_TASK_ID, status: { state: 'starting' } },
					{
						type: 'status',
						taskId: OTHER_TASK_ID,
						status: {
							state: 'stopped',
							error: 'Could not start Chromium for the task browser: Failed to launch the browser process.',
						},
					},
				])
			}).pipe(Effect.scoped),
		),
	)

	it.live('a browser that exits on its own publishes stopped with a reason', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				fake.launches[0]?.crash()
				yield* settle
				expect(statuses(events).at(-1)).toEqual({ state: 'stopped', error: 'The browser closed unexpectedly.' })
			}).pipe(Effect.scoped),
		),
	)

	it.live('a browser whose screencast cannot start still runs for the agent', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				fake.failNextScreencast(new Error('Target closed'))
				const status = yield* service.start(TASK_ID)
				expect(status.state).toBe('running')
				expect(fake.launches[0]?.page.screencastStarts).toBe(0)
				expect((yield* service.page(TASK_ID)).url()).toBe('about:blank')
			}).pipe(Effect.scoped),
		),
	)

	it.live('lists the browsers that are running', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service } = yield* makeService(home)
				expect(yield* service.list).toEqual([])
				yield* service.start(TASK_ID)
				yield* service.start(OTHER_TASK_ID)
				yield* service.stop(OTHER_TASK_ID)
				expect(yield* service.list).toEqual([
					{
						taskId: TASK_ID,
						status: {
							state: 'running',
							url: 'about:blank',
							title: '',
							driver: { kind: 'idle' },
							diagnostics: NO_TROUBLE,
						},
					},
				])
			}).pipe(Effect.scoped),
		),
	)
})
