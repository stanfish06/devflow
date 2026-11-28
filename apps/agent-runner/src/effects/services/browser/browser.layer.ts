import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { Cause, Config, Duration, Effect, Layer, Option, PubSub, Semaphore, Stream } from 'effect'

import {
	type BrowserLauncher,
	type BrowserViewport,
	DEFAULT_BROWSER_VIEWPORT,
	type LaunchedBrowser,
	makePlaywrightLauncher,
} from '@/browser/browser-launcher'
import { browsersDir, profileDir } from '@/browser/browser-paths'
import { type BrowserBridge, defaultNetworkBridge, type NetworkBridge } from '@/browser/network-bridge'
import type { Screencast, ScreencastFrame } from '@/browser/screencast'
import { type SessionSandbox, sessionSandbox } from '@/devflow/agent-sandbox'
import logger from '@/logger'

import { DaemonCollections } from '../daemon-collections/daemon-collections.service'
import { BrowserLaunchError, BrowserNotRunningError, BrowserTaskUnknownError, describeCause } from './browser.errors'
import { BrowserService, type BrowserStatus, type TaskBrowserStatus } from './browser.service'

const TITLE_TIMEOUT = Duration.seconds(2)
const CLOSE_TIMEOUT = Duration.seconds(10)

export interface BrowserServiceOptions {
	readonly launcher: BrowserLauncher
	/** DEVFLOW_HOME: profiles go in `browser/<taskId>/profile`. */
	readonly home: string
	/** The sandbox the task's agents run in, which decides how the browser reaches their `localhost`. */
	readonly taskSandbox: (taskId: string) => Effect.Effect<SessionSandbox, BrowserTaskUnknownError>
	/** Opens the way into that sandbox (network-bridge.ts). */
	readonly bridge: NetworkBridge
	readonly viewport?: BrowserViewport
}

/** What a running browser hangs off its page: the navigation listener and the screencast. */
interface Attachments {
	unwatch: () => void
	screencast: Screencast | null
}

type Entry =
	| { readonly state: 'starting' }
	| {
			readonly state: 'running'
			readonly browser: LaunchedBrowser
			readonly bridge: BrowserBridge | null
			readonly attachments: Attachments
	  }

/** Detaching never fails the caller: the browser is going away either way. */
const detach = (attachments: Attachments) =>
	Effect.promise(async () => {
		attachments.unwatch()
		await attachments.screencast?.stop().catch(() => undefined)
	}).pipe(Effect.timeoutOption(CLOSE_TIMEOUT), Effect.asVoid)

const startFailure = (cause: Cause.Cause<unknown>) => {
	const error = Cause.squash(cause)
	return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
		? error.message
		: describeCause(error)
}

/** Releases a bridge; it never fails the caller, whose browser is already gone. */
const closeBridge = (taskId: string, bridge: BrowserBridge | null) =>
	bridge === null
		? Effect.void
		: Effect.tryPromise(() => bridge.close()).pipe(
				Effect.timeoutOption(CLOSE_TIMEOUT),
				Effect.catchCause((cause) =>
					Effect.logWarning('Could not close the task browser network bridge').pipe(
						Effect.annotateLogs({ taskId, cause }),
					),
				),
				Effect.asVoid,
			)

/**
 * The per-task browser registry. Start and stop for one task run one at a time; `status` and `page`
 * read without waiting, so a browser that is still starting reads as `starting`.
 */
export const makeBrowserService = (options: BrowserServiceOptions) =>
	Effect.gen(function* () {
		const entries = new Map<string, Entry>()
		const locks = new Map<string, Semaphore.Semaphore>()
		const frameSeq = new Map<string, number>()
		const viewport = options.viewport ?? DEFAULT_BROWSER_VIEWPORT
		const events = yield* PubSub.unbounded<BrowserEvent>()

		const emitStatus = (taskId: string, status: BrowserStatus) => {
			PubSub.publishUnsafe(events, { type: 'status', taskId, status })
		}
		const isCurrent = (taskId: string, browser: LaunchedBrowser) => {
			const entry = entries.get(taskId)
			return entry?.state === 'running' && entry.browser === browser
		}

		const withTaskLock = <A, E>(taskId: string, effect: Effect.Effect<A, E>) =>
			Effect.suspend(() => {
				let lock = locks.get(taskId)
				if (lock === undefined) {
					lock = Semaphore.makeUnsafe(1)
					locks.set(taskId, lock)
				}
				return lock.withPermits(1)(effect)
			})

		const runningStatus = (browser: LaunchedBrowser) =>
			Effect.tryPromise(() => browser.page.title()).pipe(
				Effect.timeoutOption(TITLE_TIMEOUT),
				Effect.map(Option.getOrUndefined),
				Effect.orElseSucceed(() => undefined),
				Effect.map((title): BrowserStatus => ({ state: 'running', url: browser.page.url(), title })),
			)

		/** After a navigation: the new URL, and the title once the page has one. */
		const publishRunning = (taskId: string, browser: LaunchedBrowser) => {
			Effect.runFork(
				runningStatus(browser).pipe(
					Effect.tap((status) =>
						Effect.sync(() => {
							if (isCurrent(taskId, browser)) emitStatus(taskId, status)
						}),
					),
				),
			)
		}

		const publishFrame = (taskId: string, browser: LaunchedBrowser, frame: ScreencastFrame) => {
			if (!isCurrent(taskId, browser)) return
			const seq = frameSeq.get(taskId) ?? 0
			frameSeq.set(taskId, seq + 1)
			PubSub.publishUnsafe(events, { type: 'frame', taskId, seq, ...frame })
		}

		/**
		 * Fills in the running entry's attachments. The entry exists first, so the screencast's first
		 * frame is not dropped. A browser without a live view still works for the agent, so a failed
		 * screencast is only logged.
		 */
		const attach = (taskId: string, browser: LaunchedBrowser, attachments: Attachments) =>
			Effect.gen(function* () {
				attachments.unwatch = browser.page.onNavigated(() => publishRunning(taskId, browser))
				attachments.screencast = yield* Effect.tryPromise(() =>
					browser.page.startScreencast((frame) => publishFrame(taskId, browser, frame)),
				).pipe(
					Effect.catchCause((cause) =>
						Effect.logWarning('Could not start the task browser screencast').pipe(
							Effect.annotateLogs({ taskId, cause }),
							Effect.as(null),
						),
					),
				)
			})

		const launch = (taskId: string, sandbox: SessionSandbox) =>
			Effect.gen(function* () {
				const bridge = yield* options.bridge.forTask({ id: taskId, sandbox })
				const browser = yield* Effect.gen(function* () {
					yield* Effect.tryPromise({
						try: () => options.launcher.install(),
						catch: (cause) => new BrowserLaunchError({ taskId, stage: 'install', cause }),
					})
					const profile = profileDir(options.home, taskId)
					return yield* Effect.tryPromise({
						try: async () => {
							await mkdir(profile, { recursive: true })
							return options.launcher.launchPersistentContext(profile, {
								proxy: bridge?.proxy ?? null,
								viewport,
								ignoreHTTPSErrors: true,
							})
						},
						catch: (cause) => new BrowserLaunchError({ taskId, stage: 'launch', cause }),
					})
				}).pipe(Effect.onError(() => closeBridge(taskId, bridge)))
				return { browser, bridge }
			})

		const start = (taskId: string) =>
			withTaskLock(
				taskId,
				Effect.gen(function* () {
					const existing = entries.get(taskId)
					if (existing?.state === 'running') return yield* runningStatus(existing.browser)
					const sandbox = yield* options.taskSandbox(taskId)
					entries.set(taskId, { state: 'starting' })
					emitStatus(taskId, { state: 'starting' })
					// Any failure, defects included, leaves the browser stopped rather than stuck starting.
					const { browser, bridge } = yield* launch(taskId, sandbox).pipe(
						Effect.onError(() => Effect.sync(() => entries.delete(taskId))),
					)
					browser.onClose(() => {
						const entry = entries.get(taskId)
						if (entry?.state !== 'running' || entry.browser !== browser) return
						entries.delete(taskId)
						entry.attachments.unwatch()
						logger.warn({ taskId }, 'The task browser closed unexpectedly')
						emitStatus(taskId, { state: 'stopped', error: 'The browser closed unexpectedly.' })
						bridge
							?.close()
							.catch((error: unknown) =>
								logger.warn({ taskId, error }, 'Could not close the task browser network bridge'),
							)
					})
					const attachments: Attachments = { unwatch: () => undefined, screencast: null }
					entries.set(taskId, { state: 'running', browser, bridge, attachments })
					yield* attach(taskId, browser, attachments)
					yield* Effect.logInfo('Task browser started').pipe(Effect.annotateLogs({ taskId, sandbox }))
					const status = yield* runningStatus(browser)
					if (isCurrent(taskId, browser)) emitStatus(taskId, status)
					return status
				}).pipe(
					Effect.onError((cause) =>
						Effect.sync(() => {
							if (entries.has(taskId)) return
							emitStatus(taskId, { state: 'stopped', error: startFailure(cause) })
						}),
					),
				),
				// A caller that gives up must not leave a Chromium nobody tracks.
			).pipe(Effect.uninterruptible)

		const stop = (taskId: string) =>
			withTaskLock(
				taskId,
				Effect.gen(function* () {
					const entry = entries.get(taskId)
					if (entry?.state !== 'running') return
					entries.delete(taskId)
					yield* detach(entry.attachments)
					yield* Effect.promise(() => entry.browser.close().catch(() => undefined)).pipe(
						Effect.timeoutOption(CLOSE_TIMEOUT),
					)
					yield* closeBridge(taskId, entry.bridge)
					emitStatus(taskId, { state: 'stopped' })
					yield* Effect.logInfo('Task browser stopped').pipe(Effect.annotateLogs({ taskId }))
				}),
			).pipe(Effect.uninterruptible)

		const status = (taskId: string) =>
			Effect.suspend(() => {
				const entry = entries.get(taskId)
				if (entry === undefined) return Effect.succeed<BrowserStatus>({ state: 'stopped' })
				if (entry.state === 'starting') return Effect.succeed<BrowserStatus>({ state: 'starting' })
				return runningStatus(entry.browser)
			})

		const page = (taskId: string) =>
			Effect.suspend(() => {
				const entry = entries.get(taskId)
				return entry?.state === 'running'
					? Effect.succeed(entry.browser.page)
					: Effect.fail(new BrowserNotRunningError({ taskId }))
			})

		const stopAll = Effect.suspend(() =>
			Effect.forEach([...entries.keys()], stop, { concurrency: 'unbounded' }),
		).pipe(Effect.asVoid)

		const list = Effect.suspend(() =>
			Effect.forEach(
				[...entries.keys()],
				(taskId) =>
					status(taskId).pipe(Effect.map((current): TaskBrowserStatus => ({ taskId, status: current }))),
				{ concurrency: 'unbounded' },
			),
		).pipe(Effect.map((all) => all.filter((entry) => entry.status.state !== 'stopped')))

		yield* Effect.addFinalizer(() => stopAll)

		return BrowserService.of({
			start,
			stop,
			status,
			page,
			stopAll,
			list,
			events: Stream.fromPubSub(events),
		})
	})

/** Playwright Chromium under DEVFLOW_HOME; a task's sandbox comes from its synced row. */
export const BrowserServiceLive = Layer.effect(
	BrowserService,
	Effect.gen(function* () {
		const collections = yield* DaemonCollections
		const home = yield* Config.String('DEVFLOW_HOME').pipe(Config.withDefault(join(homedir(), '.devflow')))
		const taskSandbox = (taskId: string) =>
			collections.current.pipe(
				Effect.flatMap((current) => {
					const task = current.tasks.toArray.find((row) => row.id === taskId)
					return task === undefined
						? Effect.fail(new BrowserTaskUnknownError({ taskId }))
						: Effect.succeed(sessionSandbox(task))
				}),
			)
		return yield* makeBrowserService({
			launcher: makePlaywrightLauncher(browsersDir(home)),
			home,
			taskSandbox,
			bridge: defaultNetworkBridge,
		})
	}),
)
