import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import {
	Cause,
	Clock,
	Config,
	Deferred,
	Duration,
	Effect,
	Fiber,
	Layer,
	Option,
	PubSub,
	Semaphore,
	Stream,
} from 'effect'

import {
	type BrowserLauncher,
	type BrowserPage,
	type BrowserViewport,
	DEFAULT_BROWSER_VIEWPORT,
	type LaunchedBrowser,
	makePlaywrightLauncher,
} from '@/browser/browser-launcher'
import { browsersDir, profileDir, taskBrowserDir } from '@/browser/browser-paths'
import { readBrowserState, writeBrowserState } from '@/browser/browser-state'
import { type BrowserBridge, defaultNetworkBridge, type NetworkBridge } from '@/browser/network-bridge'
import type { Screencast, ScreencastFrame } from '@/browser/screencast'
import { normalizeBrowserUrl } from '@/browser/url'
import { type SessionSandbox, sessionSandbox } from '@/devflow/agent-sandbox'
import logger from '@/logger'

import { DaemonCollections } from '../daemon-collections/daemon-collections.service'
import {
	BrowserCrashedError,
	BrowserLaunchError,
	BrowserNotRunningError,
	BrowserTaskUnknownError,
	BrowserUserInControlError,
	describeCause,
} from './browser.errors'
import {
	type AgentLeaseRequest,
	type BrowserAgent,
	type BrowserDriver,
	BrowserService,
	type BrowserStartError,
	type BrowserStatus,
	type BrowserUserAction,
	type BrowserUserActionOutcome,
	type TaskBrowserStatus,
} from './browser.service'

const TITLE_TIMEOUT = Duration.seconds(2)
const CLOSE_TIMEOUT = Duration.seconds(10)

/** An agent keeps the page this long after its last call, so a run of calls holds it throughout. */
export const AGENT_LEASE_LINGER = Duration.seconds(5)
/** How long an agent call waits for the user to hand the page back. */
export const AGENT_LEASE_WAIT = Duration.seconds(30)
/** The user's control ends after this long without input from the pane. */
export const USER_CONTROL_IDLE = Duration.seconds(30)
/**
 * A page logging errors in a loop must not flood the relay: diagnostics changes are published at
 * most this often, with the counts as they are by then.
 */
export const DIAGNOSTICS_PUBLISH_INTERVAL = Duration.millis(250)
/** A browser stops after this long without an agent call, the user's input or a command from the pane. */
export const BROWSER_IDLE_TIMEOUT = Duration.minutes(15)
/** Navigations in a row are saved to state.json once they settle. */
export const BROWSER_STATE_SAVE_DELAY = Duration.millis(500)
/** How long a start waits for the last page to load again; past it the browser runs anyway. */
const RESTORE_TIMEOUT_MS = 10_000
/**
 * A page call can fail on a closed target a moment before Chromium's exit is reported; this long
 * is waited for the report, to tell the agent the browser crashed rather than that a call failed.
 */
const CLOSE_REPORT_GRACE_MS = 1_000
/** The status a crash leaves, which the agent and the pane show. */
export const BROWSER_CRASHED_REASON = 'Chromium exited unexpectedly.'
/** The user's navigations run in the background; this bounds how long one may take to commit. */
const USER_NAVIGATION_TIMEOUT_MS = 30_000
const USER_INPUT_TIMEOUT = Duration.seconds(5)

const IDLE: BrowserDriver = { kind: 'idle' }

/**
 * Who holds a running browser's page. No lease is idle. An agent lease counts its calls in
 * flight, and lingers after the last one; a user lease watches for the user going quiet.
 */
interface AgentLease {
	readonly kind: 'agent'
	agent: BrowserAgent
	sessionId: string
	active: number
	/** The session's turn ended while calls were in flight: release once they finish. */
	turnEnded: boolean
	timer: Fiber.Fiber<void> | null
}

interface UserLease {
	readonly kind: 'user'
	/** Done when the user's control ends, for agent calls waiting on it. */
	readonly released: Deferred.Deferred<void>
	lastInput: number
	timer: Fiber.Fiber<void> | null
}

type Lease = AgentLease | UserLease

const driverOfLease = (lease: Lease | undefined): BrowserDriver => {
	if (lease === undefined) return IDLE
	return lease.kind === 'agent' ? { kind: 'agent', agent: lease.agent } : { kind: 'user' }
}

const sameDriver = (a: BrowserDriver, b: BrowserDriver) =>
	a.kind === b.kind && (a.kind !== 'agent' || (b.kind === 'agent' && a.agent === b.agent))

export interface BrowserServiceOptions {
	readonly launcher: BrowserLauncher
	/** DEVFLOW_HOME: profiles go in `browser/<taskId>/profile`. */
	readonly home: string
	/** The sandbox the task's agents run in, which decides how the browser reaches their `localhost`. */
	readonly taskSandbox: (taskId: string) => Effect.Effect<SessionSandbox, BrowserTaskUnknownError>
	/** Opens the way into that sandbox (network-bridge.ts). */
	readonly bridge: NetworkBridge
	/** The viewport of a task with no saved one. */
	readonly viewport?: BrowserViewport
	readonly idleTimeout?: Duration.Input
}

/**
 * What a running browser hangs off its page (the navigation and diagnostics listeners and the
 * screencast), and what it keeps track of: pending saves and publishes, and when it was last used.
 */
interface Attachments {
	unwatch: () => void
	screencast: Screencast | null
	/** A diagnostics change is waiting to be published. */
	diagnosticsPending: boolean
	/** A navigation is waiting to be saved to state.json. */
	savePending: boolean
	/** The last agent call, user input or pane command, in clock millis. */
	lastActivity: number
	/** Stops the browser once it has been idle long enough. */
	idleTimer: Fiber.Fiber<void> | null
}

type Entry =
	| { readonly state: 'starting' }
	| {
			readonly state: 'running'
			readonly browser: LaunchedBrowser
			readonly bridge: BrowserBridge | null
			readonly attachments: Attachments
			/** The page as callers get it, whose failures say when the browser went away. */
			readonly page: BrowserPage
	  }
	/** Chromium exited on its own. Only a start or restart brings it back. */
	| { readonly state: 'crashed'; readonly error: string }

const isTargetClosed = (error: unknown) =>
	error instanceof Error &&
	(error.name === 'TargetClosedError' || /Target page, context or browser has been closed/.test(error.message))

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
 * The per-task browser registry. Start, restart, stop and purge for one task run one at a time;
 * `status` and `page` read without waiting, so a browser that is still starting reads as
 * `starting`.
 */
export const makeBrowserService = (options: BrowserServiceOptions) =>
	Effect.gen(function* () {
		const entries = new Map<string, Entry>()
		const locks = new Map<string, Semaphore.Semaphore>()
		const frameSeq = new Map<string, number>()
		const leases = new Map<string, Lease>()
		/** Each task's state.json writes, in order; a start reads the file after the last one. */
		const stateWrites = new Map<string, Promise<void>>()
		const defaultViewport = options.viewport ?? DEFAULT_BROWSER_VIEWPORT
		const idleTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(options.idleTimeout ?? BROWSER_IDLE_TIMEOUT))
		const events = yield* PubSub.unbounded<BrowserEvent>()
		// Lease and idle timers and the user's navigations run here, and end with the service.
		const scope = yield* Effect.scope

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

		/** Someone used the browser: the agent, the user, or a command from the pane. */
		const touch = (taskId: string) =>
			Effect.gen(function* () {
				const entry = entries.get(taskId)
				if (entry?.state === 'running') entry.attachments.lastActivity = yield* Clock.currentTimeMillis
			})

		/** Saves the page and viewport the browser shows now, after the task's earlier saves. */
		const persistState = (taskId: string, browser: LaunchedBrowser) => {
			const snapshot = { url: browser.page.url(), viewport: browser.page.viewport() }
			const previous = stateWrites.get(taskId) ?? Promise.resolve()
			const write = previous
				.then(() => writeBrowserState(options.home, taskId, snapshot))
				.catch((error: unknown) => logger.warn({ taskId, error }, 'Could not save the task browser state'))
			stateWrites.set(taskId, write)
			void write.then(() => {
				if (stateWrites.get(taskId) === write) stateWrites.delete(taskId)
			})
			return write
		}
		const savedState = (taskId: string) => stateWrites.get(taskId) ?? Promise.resolve()

		/** Saves once the navigations in a row settle, unless the browser stopped meanwhile. */
		const scheduleSave = (taskId: string, browser: LaunchedBrowser, attachments: Attachments) => {
			if (attachments.savePending) return
			attachments.savePending = true
			Effect.runFork(
				Effect.sleep(BROWSER_STATE_SAVE_DELAY).pipe(
					Effect.andThen(
						Effect.sync(() => {
							attachments.savePending = false
							if (isCurrent(taskId, browser)) void persistState(taskId, browser)
						}),
					),
					Effect.forkIn(scope),
				),
			)
		}

		/**
		 * The page callers get. A call that fails because the browser went away (crashed, or stopped
		 * under it) fails with the error that says so, which tells the agent what to do next. Chromium's
		 * exit can be reported a moment after the call fails, so a closed target waits briefly for it.
		 */
		const guardPage = (taskId: string, browser: LaunchedBrowser, closed: Promise<void>): BrowserPage => {
			const explain = async (error: unknown): Promise<never> => {
				if (!isTargetClosed(error) && isCurrent(taskId, browser)) throw error
				if (isCurrent(taskId, browser)) {
					await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, CLOSE_REPORT_GRACE_MS))])
				}
				const entry = entries.get(taskId)
				if (entry?.state === 'crashed') throw new BrowserCrashedError({ taskId })
				if (entry === undefined) throw new BrowserNotRunningError({ taskId })
				throw error
			}
			return new Proxy(browser.page, {
				get: (target, property) => {
					const value: unknown = Reflect.get(target, property, target)
					if (typeof value !== 'function') return value
					return (...args: unknown[]) => {
						const result: unknown = value.apply(target, args)
						return result instanceof Promise ? result.catch(explain) : result
					}
				},
			})
		}

		/** The driver is read last, so a status that waited for its title still reports the current one. */
		const runningStatus = (taskId: string, browser: LaunchedBrowser) =>
			Effect.tryPromise(() => browser.page.title()).pipe(
				Effect.timeoutOption(TITLE_TIMEOUT),
				Effect.map(Option.getOrUndefined),
				Effect.orElseSucceed(() => undefined),
				Effect.map(
					(title): BrowserStatus => ({
						state: 'running',
						url: browser.page.url(),
						title,
						driver: driverOfLease(leases.get(taskId)),
						diagnostics: browser.page.diagnostics.counts(),
					}),
				),
			)

		/** After a navigation: the new URL, and the title once the page has one. */
		const publishRunning = (taskId: string, browser: LaunchedBrowser) => {
			Effect.runFork(
				runningStatus(taskId, browser).pipe(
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

		/** Publishes new diagnostics counts once the interval passes, however many changes came in it. */
		const publishDiagnostics = (taskId: string, browser: LaunchedBrowser, attachments: Attachments) => {
			if (attachments.diagnosticsPending) return
			attachments.diagnosticsPending = true
			Effect.runFork(
				Effect.sleep(DIAGNOSTICS_PUBLISH_INTERVAL).pipe(
					Effect.andThen(
						Effect.sync(() => {
							attachments.diagnosticsPending = false
							publishRunning(taskId, browser)
						}),
					),
					Effect.forkIn(scope),
				),
			)
		}

		/**
		 * Fills in the running entry's attachments. The entry exists first, so the screencast's first
		 * frame is not dropped. A browser without a live view still works for the agent, so a failed
		 * screencast is only logged.
		 */
		const attach = (taskId: string, browser: LaunchedBrowser, attachments: Attachments) =>
			Effect.gen(function* () {
				const unwatchNavigation = browser.page.onNavigated(() => {
					publishRunning(taskId, browser)
					scheduleSave(taskId, browser, attachments)
				})
				const unwatchDiagnostics = browser.page.diagnostics.onChange(() =>
					publishDiagnostics(taskId, browser, attachments),
				)
				attachments.unwatch = () => {
					unwatchNavigation()
					unwatchDiagnostics()
				}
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

		/** Publishes the running browser's status, for a change of driver. */
		const announce = (taskId: string) => {
			const entry = entries.get(taskId)
			if (entry?.state === 'running') publishRunning(taskId, entry.browser)
		}

		/**
		 * Makes `next` the task's lease (none: idle). The old lease's timer stops, agent calls waiting
		 * on the user wake up, and watchers hear of a change of driver.
		 */
		const replaceLease = (taskId: string, next: Lease | undefined) =>
			Effect.gen(function* () {
				const previous = leases.get(taskId)
				if (previous === next) return
				const before = driverOfLease(previous)
				if (next === undefined) leases.delete(taskId)
				else leases.set(taskId, next)
				if (!sameDriver(before, driverOfLease(next))) announce(taskId)
				if (previous === undefined) return
				const timer = previous.timer
				previous.timer = null
				if (previous.kind === 'user') yield* Deferred.succeed(previous.released, undefined)
				if (timer !== null) yield* Fiber.interrupt(timer)
			})

		/** Ends the lease from its own timer, which must not wait for itself to be interrupted. */
		const expire = (taskId: string, lease: Lease) =>
			Effect.suspend(() => {
				if (leases.get(taskId) !== lease) return Effect.void
				lease.timer = null
				return replaceLease(taskId, undefined)
			})

		const lingerAgentLease = (taskId: string, lease: AgentLease) =>
			Effect.gen(function* () {
				if (lease.timer !== null) yield* Fiber.interrupt(lease.timer)
				lease.timer = yield* Effect.sleep(AGENT_LEASE_LINGER).pipe(
					Effect.andThen(Effect.suspend(() => (lease.active > 0 ? Effect.void : expire(taskId, lease)))),
					Effect.forkIn(scope),
				)
			})

		const watchUserControl = (taskId: string, lease: UserLease) =>
			Effect.gen(function* () {
				while (true) {
					const quiet = (yield* Clock.currentTimeMillis) - lease.lastInput
					const remaining = Duration.toMillis(USER_CONTROL_IDLE) - quiet
					if (remaining <= 0) break
					yield* Effect.sleep(Duration.millis(remaining))
				}
				if (leases.get(taskId) !== lease) return
				yield* Effect.logInfo('The user went quiet; the task browser is idle again').pipe(
					Effect.annotateLogs({ taskId }),
				)
				yield* expire(taskId, lease)
			}).pipe(Effect.forkIn(scope))

		/**
		 * Takes the agent lease for one call: the lease it now holds, or null when the browser is not
		 * running. While the user has control it waits, up to AGENT_LEASE_WAIT.
		 */
		const acquireAgentLease = (request: AgentLeaseRequest) =>
			Effect.gen(function* () {
				const { taskId } = request
				const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(AGENT_LEASE_WAIT)
				while (true) {
					if (entries.get(taskId)?.state !== 'running') return null
					const current = leases.get(taskId)
					if (current?.kind === 'user') {
						const remaining = deadline - (yield* Clock.currentTimeMillis)
						if (remaining <= 0) return yield* Effect.fail(new BrowserUserInControlError({ taskId }))
						yield* Deferred.await(current.released).pipe(Effect.timeoutOption(Duration.millis(remaining)))
						continue
					}
					if (current?.kind === 'agent') {
						current.active += 1
						current.turnEnded = false
						current.sessionId = request.sessionId
						if (current.timer !== null) {
							const timer = current.timer
							current.timer = null
							yield* Fiber.interrupt(timer)
						}
						// Another agent in the same task takes the lease over, calls in flight included.
						if (current.agent !== request.agent) {
							current.agent = request.agent
							announce(taskId)
						}
						return current
					}
					const lease: AgentLease = {
						kind: 'agent',
						agent: request.agent,
						sessionId: request.sessionId,
						active: 1,
						turnEnded: false,
						timer: null,
					}
					yield* replaceLease(taskId, lease)
					return lease
				}
			})

		const releaseAgentCall = (taskId: string, lease: AgentLease) =>
			Effect.suspend(() => {
				if (leases.get(taskId) !== lease) return Effect.void
				lease.active -= 1
				if (lease.active > 0) return Effect.void
				return lease.turnEnded ? replaceLease(taskId, undefined) : lingerAgentLease(taskId, lease)
			})

		const withAgentLease = <A, E, R>(request: AgentLeaseRequest, effect: Effect.Effect<A, E, R>) =>
			Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					yield* touch(request.taskId)
					const lease = yield* restore(acquireAgentLease(request))
					if (lease === null) return yield* restore(effect)
					return yield* restore(effect).pipe(
						Effect.ensuring(Effect.andThen(touch(request.taskId), releaseAgentCall(request.taskId, lease))),
					)
				}),
			)

		const turnEnded = (sessionId: string) =>
			Effect.forEach(
				[...leases],
				([taskId, lease]) => {
					if (lease.kind !== 'agent' || lease.sessionId !== sessionId) return Effect.void
					if (lease.active > 0) {
						lease.turnEnded = true
						return Effect.void
					}
					return replaceLease(taskId, undefined)
				},
				{ discard: true },
			)

		const takeControl = (taskId: string) =>
			Effect.gen(function* () {
				if (entries.get(taskId)?.state !== 'running') return
				yield* touch(taskId)
				const now = yield* Clock.currentTimeMillis
				const current = leases.get(taskId)
				if (current?.kind === 'user') {
					current.lastInput = now
					return
				}
				const released = yield* Deferred.make<void>()
				const lease: UserLease = { kind: 'user', released, lastInput: now, timer: null }
				yield* replaceLease(taskId, lease)
				lease.timer = yield* watchUserControl(taskId, lease)
				yield* Effect.logInfo('The user took control of the task browser').pipe(Effect.annotateLogs({ taskId }))
			})

		const releaseControl = (taskId: string) =>
			Effect.andThen(
				touch(taskId),
				Effect.suspend(() =>
					leases.get(taskId)?.kind === 'user' ? replaceLease(taskId, undefined) : Effect.void,
				),
			)

		/** A user navigation runs in the background, so the inputs after it are not held up. */
		const navigateInBackground = (taskId: string, action: string, run: () => Promise<unknown>) =>
			Effect.tryPromise(run).pipe(
				// Chromium shows its own error page, which the user sees in the pane.
				Effect.catchCause((cause) =>
					Effect.logDebug('A task browser navigation from the pane failed').pipe(
						Effect.annotateLogs({ taskId, action, cause }),
					),
				),
				Effect.forkIn(scope),
				Effect.asVoid,
			)

		const userAction = (taskId: string, action: BrowserUserAction) =>
			Effect.gen(function* () {
				const entry = entries.get(taskId)
				if (entry?.state !== 'running') return 'not-running'
				yield* touch(taskId)
				const lease = leases.get(taskId)
				if (lease?.kind === 'agent') return 'dropped'
				if (lease?.kind === 'user') lease.lastInput = yield* Clock.currentTimeMillis
				const page = entry.browser.page
				switch (action.type) {
					case 'input':
						yield* Effect.tryPromise(async () => {
							for (const event of action.events) await page.dispatchInput(event)
						}).pipe(
							Effect.timeout(USER_INPUT_TIMEOUT),
							Effect.catchCause((cause) =>
								Effect.logWarning('Could not replay input on the task browser').pipe(
									Effect.annotateLogs({ taskId, cause }),
								),
							),
						)
						return 'done'
					case 'navigate': {
						const target = normalizeBrowserUrl(action.url)
						if ('error' in target) return 'invalid'
						yield* navigateInBackground(taskId, 'navigate', () =>
							page.goto(target.url, USER_NAVIGATION_TIMEOUT_MS, 'commit'),
						)
						return 'done'
					}
					case 'back':
						yield* navigateInBackground(taskId, 'back', () => page.goBack(USER_NAVIGATION_TIMEOUT_MS))
						return 'done'
					case 'forward':
						yield* navigateInBackground(taskId, 'forward', () => page.goForward(USER_NAVIGATION_TIMEOUT_MS))
						return 'done'
					case 'reload':
						yield* navigateInBackground(taskId, 'reload', () => page.reload(USER_NAVIGATION_TIMEOUT_MS))
						return 'done'
				}
			}).pipe(Effect.map((outcome): BrowserUserActionOutcome => outcome))

		/** Stops the browser once nobody has used it for the idle timeout. An agent call in flight is use. */
		const watchIdle = (taskId: string, browser: LaunchedBrowser, attachments: Attachments) =>
			Effect.gen(function* () {
				while (true) {
					const now = yield* Clock.currentTimeMillis
					const lease = leases.get(taskId)
					if (lease?.kind === 'agent' && lease.active > 0) attachments.lastActivity = now
					const remaining = idleTimeoutMs - (now - attachments.lastActivity)
					if (remaining <= 0) break
					yield* Effect.sleep(Duration.millis(remaining))
				}
				// The stop below must not wait for this fiber to be interrupted.
				attachments.idleTimer = null
				if (!isCurrent(taskId, browser)) return
				yield* Effect.logInfo('Stopping the idle task browser').pipe(
					Effect.annotateLogs({ taskId, idleMinutes: idleTimeoutMs / 60_000 }),
				)
				yield* withTaskLock(
					taskId,
					Effect.suspend(() => (isCurrent(taskId, browser) ? stopLocked(taskId) : Effect.void)),
				)
			}).pipe(Effect.forkIn(scope))

		const launch = (taskId: string, sandbox: SessionSandbox, viewport: BrowserViewport) =>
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

		/** What a crash leaves: the browser down and saying so, and nothing it held still held. */
		const crashed = (taskId: string, entry: Extract<Entry, { state: 'running' }>) => {
			entries.set(taskId, { state: 'crashed', error: BROWSER_CRASHED_REASON })
			entry.attachments.unwatch()
			const idle = entry.attachments.idleTimer
			entry.attachments.idleTimer = null
			Effect.runFork(
				Effect.andThen(replaceLease(taskId, undefined), idle === null ? Effect.void : Fiber.interrupt(idle)),
			)
			// Chromium's last page is still known, so a restart reopens it.
			void persistState(taskId, entry.browser)
			logger.warn({ taskId }, 'The task browser crashed')
			emitStatus(taskId, { state: 'crashed', error: BROWSER_CRASHED_REASON })
			entry.bridge
				?.close()
				.catch((error: unknown) =>
					logger.warn({ taskId, error }, 'Could not close the task browser network bridge'),
				)
		}

		const startLocked = (taskId: string): Effect.Effect<BrowserStatus, BrowserStartError> =>
			Effect.gen(function* () {
				const existing = entries.get(taskId)
				if (existing?.state === 'running') {
					yield* touch(taskId)
					return yield* runningStatus(taskId, existing.browser)
				}
				const sandbox = yield* options.taskSandbox(taskId)
				entries.set(taskId, { state: 'starting' })
				emitStatus(taskId, { state: 'starting' })
				// Any failure, defects included, leaves the browser stopped rather than stuck starting.
				const { browser, bridge, resumed, closed } = yield* Effect.gen(function* () {
					const saved = yield* Effect.promise(() =>
						savedState(taskId).then(() => readBrowserState(options.home, taskId)),
					)
					const launched = yield* launch(taskId, sandbox, saved.viewport ?? defaultViewport)
					let exited = false
					let reportClose = () => {}
					const closed = new Promise<void>((resolve) => {
						reportClose = resolve
					})
					launched.browser.onClose(() => {
						exited = true
						reportClose()
						const entry = entries.get(taskId)
						if (entry?.state === 'running' && entry.browser === launched.browser) crashed(taskId, entry)
					})
					// Back to the page it showed last. One that does not load (a dev server that is down)
					// shows Chromium's error page, and the browser runs all the same.
					if (saved.lastUrl !== undefined) {
						const lastUrl = saved.lastUrl
						yield* Effect.tryPromise(() =>
							launched.browser.page.goto(lastUrl, RESTORE_TIMEOUT_MS, 'load'),
						).pipe(
							Effect.catchCause((cause) =>
								Effect.logInfo('The task browser could not reopen its last page').pipe(
									Effect.annotateLogs({ taskId, lastUrl, cause }),
								),
							),
						)
					}
					if (exited) {
						yield* closeBridge(taskId, launched.bridge)
						return yield* Effect.fail(
							new BrowserLaunchError({
								taskId,
								stage: 'launch',
								cause: new Error('Chromium exited while it was starting.'),
							}),
						)
					}
					return { ...launched, resumed: saved.lastUrl, closed }
				}).pipe(Effect.onError(() => Effect.sync(() => entries.delete(taskId))))
				const attachments: Attachments = {
					unwatch: () => undefined,
					screencast: null,
					diagnosticsPending: false,
					savePending: false,
					lastActivity: yield* Clock.currentTimeMillis,
					idleTimer: null,
				}
				entries.set(taskId, {
					state: 'running',
					browser,
					bridge,
					attachments,
					page: guardPage(taskId, browser, closed),
				})
				yield* attach(taskId, browser, attachments)
				attachments.idleTimer = yield* watchIdle(taskId, browser, attachments)
				yield* Effect.logInfo('Task browser started').pipe(
					Effect.annotateLogs({ taskId, sandbox, resumed: resumed ?? null }),
				)
				const status = yield* runningStatus(taskId, browser)
				if (isCurrent(taskId, browser)) emitStatus(taskId, status)
				return status
			}).pipe(
				Effect.onError((cause) =>
					Effect.sync(() => {
						if (entries.has(taskId)) return
						emitStatus(taskId, { state: 'stopped', error: startFailure(cause) })
					}),
				),
			)

		/** Stops whatever the task's browser is; a crashed one becomes stopped. Runs under the task lock. */
		function stopLocked(taskId: string): Effect.Effect<void> {
			return Effect.gen(function* () {
				const entry = entries.get(taskId)
				if (entry === undefined || entry.state === 'starting') return
				entries.delete(taskId)
				if (entry.state === 'crashed') {
					emitStatus(taskId, { state: 'stopped' })
					return
				}
				// Stop ends any lease; agent calls waiting on the user find the browser stopped.
				yield* replaceLease(taskId, undefined)
				const idle = entry.attachments.idleTimer
				entry.attachments.idleTimer = null
				if (idle !== null) yield* Fiber.interrupt(idle)
				yield* Effect.promise(() => persistState(taskId, entry.browser))
				yield* detach(entry.attachments)
				yield* Effect.promise(() => entry.browser.close().catch(() => undefined)).pipe(
					Effect.timeoutOption(CLOSE_TIMEOUT),
				)
				yield* closeBridge(taskId, entry.bridge)
				emitStatus(taskId, { state: 'stopped' })
				yield* Effect.logInfo('Task browser stopped').pipe(Effect.annotateLogs({ taskId }))
			})
		}

		// A caller that gives up must not leave a Chromium nobody tracks.
		const start = (taskId: string) => withTaskLock(taskId, startLocked(taskId)).pipe(Effect.uninterruptible)

		const restart = (taskId: string) =>
			withTaskLock(
				taskId,
				Effect.suspend(() =>
					Effect.logInfo('Restarting the task browser').pipe(
						Effect.annotateLogs({ taskId, state: entries.get(taskId)?.state ?? 'stopped' }),
						Effect.andThen(stopLocked(taskId)),
						Effect.andThen(startLocked(taskId)),
					),
				),
			).pipe(Effect.uninterruptible)

		const stop = (taskId: string) => withTaskLock(taskId, stopLocked(taskId)).pipe(Effect.uninterruptible)

		const purge = (taskId: string) =>
			withTaskLock(
				taskId,
				Effect.gen(function* () {
					yield* stopLocked(taskId)
					yield* Effect.promise(() => savedState(taskId))
					// A task that never had a browser here has nothing to delete, and says nothing.
					const removed = yield* Effect.tryPromise(async () => {
						const dir = taskBrowserDir(options.home, taskId)
						if (!(await stat(dir).catch(() => null))) return null
						await rm(dir, { recursive: true, force: true })
						return dir
					}).pipe(
						Effect.option,
						Effect.map((dir) => Option.flatMap(dir, Option.fromNullOr)),
					)
					frameSeq.delete(taskId)
					if (Option.isSome(removed)) {
						yield* Effect.logInfo('Deleted the task browser profile').pipe(
							Effect.annotateLogs({ taskId, dir: removed.value }),
						)
					}
				}),
			).pipe(
				Effect.catchCause((cause) =>
					Effect.logWarning('Could not delete the task browser profile').pipe(
						Effect.annotateLogs({ taskId, cause }),
					),
				),
				Effect.uninterruptible,
			)

		const storedTaskIds = Effect.promise(async () => {
			const entriesOnDisk = await readdir(join(options.home, 'browser'), { withFileTypes: true }).catch(() => [])
			return entriesOnDisk.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
		})

		const status = (taskId: string) =>
			Effect.suspend(() => {
				const entry = entries.get(taskId)
				if (entry === undefined) return Effect.succeed<BrowserStatus>({ state: 'stopped' })
				if (entry.state === 'starting') return Effect.succeed<BrowserStatus>({ state: 'starting' })
				if (entry.state === 'crashed')
					return Effect.succeed<BrowserStatus>({ state: 'crashed', error: entry.error })
				return runningStatus(taskId, entry.browser)
			})

		const page = (taskId: string) =>
			Effect.suspend((): Effect.Effect<BrowserPage, BrowserNotRunningError | BrowserCrashedError> => {
				const entry = entries.get(taskId)
				if (entry?.state === 'running') return touch(taskId).pipe(Effect.as(entry.page))
				if (entry?.state === 'crashed') return Effect.fail(new BrowserCrashedError({ taskId }))
				return Effect.fail(new BrowserNotRunningError({ taskId }))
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
			restart,
			stop,
			purge,
			storedTaskIds,
			status,
			page,
			withAgentLease,
			turnEnded,
			takeControl,
			releaseControl,
			userAction,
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
