import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { DEFAULT_BROWSER_VIEWPORT } from '@/browser/browser-launcher'
import type { BrowserBridge, NetworkBridge } from '@/browser/network-bridge'
import type { SessionSandbox } from '@/devflow/agent-sandbox'
import {
	BrowserCrashedError,
	BrowserNotRunningError,
	BrowserSandboxUnavailableError,
	BrowserTaskUnknownError,
} from '@/effects/services/browser/browser.errors'
import { makeBrowserService } from '@/effects/services/browser/browser.layer'
import type { BrowserService } from '@/effects/services/browser/browser.service'

import { makeFakeBrowserLauncher } from '../mocks/browser.mock'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const OTHER_TASK_ID = '0196a7b2-5c1e-7000-8000-00000000c3d4'
const NO_TROUBLE = { consoleErrors: 0, failedRequests: 0 }

/** What Playwright fails a call with when its page, context or browser closed under it. */
const targetClosed = () =>
	Object.assign(new Error('page.goto: Target page, context or browser has been closed'), {
		name: 'TargetClosedError',
	})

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

	it.live('a browser that exits on its own reads as crashed until it is started, restarted or stopped', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				fake.launches[0]?.crash()
				const crashed = { state: 'crashed', error: 'Chromium exited unexpectedly.' }
				expect(yield* service.status(TASK_ID)).toEqual(crashed)
				const error = yield* Effect.flip(service.page(TASK_ID))
				expect(error._tag).toBe('BrowserCrashedError')
				expect(error.message).toBe(
					'The task browser crashed. Call browser_restart to start it again on the same profile and page.',
				)
				// Nothing brings it back on its own; it is listed, so the relay keeps reporting it.
				expect(fake.launches).toHaveLength(1)
				expect(yield* service.list).toEqual([{ taskId: TASK_ID, status: crashed }])

				expect((yield* service.restart(TASK_ID)).state).toBe('running')
				expect(fake.launches).toHaveLength(2)
				fake.launches[1]?.crash()
				expect((yield* service.start(TASK_ID)).state).toBe('running')
				expect(fake.launches).toHaveLength(3)
				fake.launches[2]?.crash()
				yield* service.stop(TASK_ID)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })
				expect(yield* service.list).toEqual([])
			}).pipe(Effect.scoped),
		),
	)

	it.live('a page call in flight when Chromium exits fails with "crashed", not with Playwright\'s error', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				const launch = fake.launches[0]
				if (!launch) throw new Error('no launch')
				const page = yield* service.page(TASK_ID)
				launch.page.onGoto = () => launch.page.closed
				const call = Effect.runPromise(
					Effect.tryPromise(() => page.goto('http://localhost:5173/', 1_000)).pipe(Effect.flip),
				)
				// Playwright fails the call first, and reports the exit a moment later.
				launch.page.close(targetClosed())
				yield* Effect.sleep('20 millis')
				launch.crash()
				const error = yield* Effect.promise(() => call)
				expect((error as { cause?: unknown }).cause).toBeInstanceOf(BrowserCrashedError)
			}).pipe(Effect.scoped),
		),
	)

	it.live('a page call that fails because the browser was stopped says it is not running', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				const launch = fake.launches[0]
				if (!launch) throw new Error('no launch')
				const page = yield* service.page(TASK_ID)
				launch.page.onGoto = () => launch.page.closed
				const call = Effect.runPromise(
					Effect.tryPromise(() => page.goto('http://localhost:5173/', 1_000)).pipe(Effect.flip),
				)
				yield* service.stop(TASK_ID)
				launch.page.close(targetClosed())
				const error = yield* Effect.promise(() => call)
				expect((error as { cause?: unknown }).cause).toBeInstanceOf(BrowserNotRunningError)

				// Other failures of a running browser stay as they are.
				yield* service.start(TASK_ID)
				const next = fake.launches[1]?.page
				if (!next) throw new Error('no launch')
				next.onGoto = () => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED'))
				const restarted = yield* service.page(TASK_ID)
				const refused = yield* Effect.flip(Effect.tryPromise(() => restarted.goto('http://x/', 1_000)))
				expect(String((refused as { cause?: unknown }).cause)).toContain('ERR_CONNECTION_REFUSED')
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

	it.live('a browser that exits on its own publishes crashed with a reason, and stopping it publishes stopped', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				fake.launches[0]?.crash()
				yield* settle
				expect(statuses(events).at(-1)).toEqual({ state: 'crashed', error: 'Chromium exited unexpectedly.' })
				yield* service.stop(TASK_ID)
				yield* settle
				expect(statuses(events).at(-1)).toEqual({ state: 'stopped' })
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

const readState = (home: string, taskId = TASK_ID) =>
	Effect.promise(async () =>
		JSON.parse(await readFile(join(home, 'browser', taskId, 'state.json'), 'utf8')),
	) as Effect.Effect<{ lastUrl?: string; viewport?: { width: number; height: number } }>

describe('BrowserService resume', () => {
	it.live('saves the last page as the browser navigates, and the next start reopens it at the same size', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				const first = fake.launches[0]?.page
				if (!first) throw new Error('no launch')
				// A fresh browser has no page to reopen.
				expect(first.visited).toEqual([])

				first.navigateTo('http://localhost:5173/signup', 'Sign up')
				first.navigateTo('http://localhost:5173/account', 'Account')
				yield* Effect.sleep('700 millis')
				expect(yield* readState(home)).toEqual({
					lastUrl: 'http://localhost:5173/account',
					viewport: DEFAULT_BROWSER_VIEWPORT,
				})

				// A Chromium error page is not worth reopening; the page before it is kept.
				first.navigateTo('chrome-error://chromewebdata/')
				first.size = { width: 390, height: 844 }
				yield* service.stop(TASK_ID)
				expect(yield* readState(home)).toEqual({
					lastUrl: 'http://localhost:5173/account',
					viewport: { width: 390, height: 844 },
				})

				const status = yield* service.start(TASK_ID)
				const second = fake.launches[1]
				expect(second?.options.viewport).toEqual({ width: 390, height: 844 })
				expect(second?.page.visited).toEqual(['http://localhost:5173/account'])
				expect(status.url).toBe('http://localhost:5173/account')
			}).pipe(Effect.scoped),
		),
	)

	it.live('restart closes the running browser and reopens its page on the same profile', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				const events = yield* collectEvents(service)
				yield* service.start(TASK_ID)
				fake.launches[0]?.page.navigateTo('http://localhost:5173/cart')
				yield* settle
				const status = yield* service.restart(TASK_ID)
				yield* settle
				expect(fake.launches[0]?.closed).toBe(true)
				expect(fake.launches[1]?.profileDir).toBe(fake.launches[0]?.profileDir)
				expect(fake.launches[1]?.page.visited).toEqual(['http://localhost:5173/cart'])
				expect(status).toMatchObject({ state: 'running', url: 'http://localhost:5173/cart' })
				expect(statuses(events).map((event) => event.state)).toEqual([
					'starting',
					'running',
					'running',
					'stopped',
					'starting',
					'running',
				])
			}).pipe(Effect.scoped),
		),
	)

	it.live('a crash keeps the page it showed, which restart reopens', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				fake.launches[0]?.page.navigateTo('http://localhost:5173/checkout')
				fake.launches[0]?.crash()
				yield* service.restart(TASK_ID)
				expect(fake.launches[1]?.page.visited).toEqual(['http://localhost:5173/checkout'])
			}).pipe(Effect.scoped),
		),
	)

	it.live('a last page that does not load leaves the browser running on the error page', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				fake.launches[0]?.page.navigateTo('http://localhost:5173/')
				yield* service.stop(TASK_ID)
				fake.failNextGoto(new Error('page.goto: net::ERR_CONNECTION_REFUSED'))
				const status = yield* service.start(TASK_ID)
				expect(status.state).toBe('running')
				// The page to reopen is still the dev server, for when it is back.
				yield* service.stop(TASK_ID)
				expect((yield* readState(home)).lastUrl).toBe('http://localhost:5173/')
			}).pipe(Effect.scoped),
		),
	)

	it.live('an unreadable state file starts on a blank page', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* Effect.promise(async () => {
					await mkdir(join(home, 'browser', TASK_ID), { recursive: true })
					await writeFile(join(home, 'browser', TASK_ID, 'state.json'), '{not json')
				})
				expect((yield* service.start(TASK_ID)).state).toBe('running')
				expect(fake.launches[0]?.options.viewport).toEqual(DEFAULT_BROWSER_VIEWPORT)
				expect(fake.launches[0]?.page.visited).toEqual([])
			}).pipe(Effect.scoped),
		),
	)
})

describe('BrowserService idle stop and purge', () => {
	it.effect('stops a browser nobody used for 15 minutes; agent calls and pane commands are use', () =>
		Effect.gen(function* () {
			const home = yield* Effect.acquireRelease(
				Effect.promise(() => mkdtemp(join(tmpdir(), 'browser-idle-'))),
				(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
			)
			const { service, fake } = yield* makeService(home)
			const lease = { taskId: TASK_ID, sessionId: 'session', agent: 'claude' as const }
			yield* service.start(TASK_ID)

			yield* TestClock.adjust('14 minutes')
			expect((yield* service.status(TASK_ID)).state).toBe('running')
			yield* service.withAgentLease(lease, Effect.void)
			yield* TestClock.adjust('14 minutes')
			expect((yield* service.status(TASK_ID)).state).toBe('running')
			yield* service.userAction(TASK_ID, { type: 'reload' })
			yield* TestClock.adjust('14 minutes')
			expect((yield* service.status(TASK_ID)).state).toBe('running')

			// A call that runs long is use for as long as it runs.
			const gate = yield* Deferred.make<void>()
			const call = yield* service.withAgentLease(lease, Deferred.await(gate)).pipe(Effect.forkChild)
			yield* TestClock.adjust('20 minutes')
			expect((yield* service.status(TASK_ID)).state).toBe('running')
			yield* Deferred.succeed(gate, undefined)
			yield* Fiber.join(call)

			yield* TestClock.adjust('14 minutes')
			expect((yield* service.status(TASK_ID)).state).toBe('running')
			yield* TestClock.adjust('1 minute')
			expect((yield* service.status(TASK_ID)).state).toBe('stopped')
			// The stop closes Chromium and saves the state in real time.
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
			expect(fake.launches[0]?.closed).toBe(true)
			expect(yield* readState(home)).toMatchObject({ viewport: DEFAULT_BROWSER_VIEWPORT })
		}).pipe(Effect.scoped),
	)

	it.live("purge stops the browser and deletes the task's profile and state", () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				yield* service.start(TASK_ID)
				yield* service.start(OTHER_TASK_ID)
				yield* service.stop(OTHER_TASK_ID)
				fake.launches[0]?.page.navigateTo('http://localhost:5173/')
				expect([...(yield* service.storedTaskIds)].sort()).toEqual([TASK_ID, OTHER_TASK_ID].sort())

				yield* service.purge(TASK_ID)
				expect(fake.launches[0]?.closed).toBe(true)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })
				expect(yield* service.storedTaskIds).toEqual([OTHER_TASK_ID])
				const exists = yield* Effect.promise(() =>
					stat(join(home, 'browser', TASK_ID)).then(
						() => true,
						() => false,
					),
				)
				expect(exists).toBe(false)

				// A task without a browser here has nothing to delete.
				yield* service.purge('0196a7b2-5c1e-7000-8000-00000000e5f6')
				expect(yield* service.storedTaskIds).toEqual([OTHER_TASK_ID])
			}).pipe(Effect.scoped),
		),
	)
})
