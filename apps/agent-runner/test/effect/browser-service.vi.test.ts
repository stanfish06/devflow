import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from '@effect/vitest'
import { Effect, Exit } from 'effect'

import { DEFAULT_BROWSER_VIEWPORT } from '@/browser/browser-launcher'
import type { SessionSandbox } from '@/devflow/agent-sandbox'
import { BrowserTaskUnknownError } from '@/effects/services/browser/browser.errors'
import { makeBrowserService } from '@/effects/services/browser/browser.layer'

import { makeFakeBrowserLauncher } from '../mocks/browser.mock'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const OTHER_TASK_ID = '0196a7b2-5c1e-7000-8000-00000000c3d4'

const withHome = <A, E>(use: (home: string) => Effect.Effect<A, E>) =>
	Effect.acquireUseRelease(
		Effect.promise(() => mkdtemp(join(tmpdir(), 'browser-service-'))),
		use,
		(home) => Effect.promise(() => rm(home, { recursive: true, force: true })),
	)

const makeService = (
	home: string,
	sandboxes: Record<string, SessionSandbox> = { [TASK_ID]: 'none', [OTHER_TASK_ID]: 'none' },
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
	}).pipe(Effect.map((service) => ({ service, fake })))
}

describe('BrowserService', () => {
	it.live('is stopped until started, and start launches one browser in the task profile', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home)
				expect(yield* service.status(TASK_ID)).toEqual({ state: 'stopped' })

				const status = yield* service.start(TASK_ID)
				expect(status).toEqual({ state: 'running', url: 'about:blank', title: '' })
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
				expect(first).toEqual({ state: 'running', url: 'http://localhost:5173/', title: 'Vite App' })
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

	it.live('refuses sandboxes the browser cannot reach yet, without launching', () =>
		withHome((home) =>
			Effect.gen(function* () {
				const { service, fake } = yield* makeService(home, { [TASK_ID]: 'docker' })
				const error = yield* Effect.flip(service.start(TASK_ID))
				expect(error._tag).toBe('BrowserSandboxUnsupportedError')
				expect(error.message).toContain('docker sandbox')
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
