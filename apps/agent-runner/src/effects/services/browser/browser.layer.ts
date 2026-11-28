import { mkdir } from 'node:fs/promises'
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
	type BrowserViewport,
	DEFAULT_BROWSER_VIEWPORT,
	type LaunchedBrowser,
	makePlaywrightLauncher,
} from '@/browser/browser-launcher'
import { browsersDir, profileDir } from '@/browser/browser-paths'
import { type BrowserBridge, defaultNetworkBridge, type NetworkBridge } from '@/browser/network-bridge'
import type { Screencast, ScreencastFrame } from '@/browser/screencast'
import { normalizeBrowserUrl } from '@/browser/url'
import { type SessionSandbox, sessionSandbox } from '@/devflow/agent-sandbox'
import logger from '@/logger'

import { DaemonCollections } from '../daemon-collections/daemon-collections.service'
import {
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
	readonly viewport?: BrowserViewport
}

/** What a running browser hangs off its page: the navigation and diagnostics listeners and the screencast. */
interface Attachments {
	unwatch: () => void
	screencast: Screencast | null
	/** A diagnostics change is waiting to be published. */
	diagnosticsPending: boolean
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
		const leases = new Map<string, Lease>()
		const viewport = options.viewport ?? DEFAULT_BROWSER_VIEWPORT
		const events = yield* PubSub.unbounded<BrowserEvent>()
		// Lease timers and the user's navigations run here, and end with the service.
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

		/**
		 * Fills in the running entry's attachments. The entry exists first, so the screencast's first
		 * frame is not dropped. A browser without a live view still works for the agent, so a failed
		 * screencast is only logged.
		 */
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

		const attach = (taskId: string, browser: LaunchedBrowser, attachments: Attachments) =>
			Effect.gen(function* () {
				const unwatchNavigation = browser.page.onNavigated(() => publishRunning(taskId, browser))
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
					const lease = yield* restore(acquireAgentLease(request))
					if (lease === null) return yield* restore(effect)
					return yield* restore(effect).pipe(Effect.ensuring(releaseAgentCall(request.taskId, lease)))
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
			Effect.suspend(() => (leases.get(taskId)?.kind === 'user' ? replaceLease(taskId, undefined) : Effect.void))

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
					if (existing?.state === 'running') return yield* runningStatus(taskId, existing.browser)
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
						Effect.runFork(replaceLease(taskId, undefined))
						logger.warn({ taskId }, 'The task browser closed unexpectedly')
						emitStatus(taskId, { state: 'stopped', error: 'The browser closed unexpectedly.' })
						bridge
							?.close()
							.catch((error: unknown) =>
								logger.warn({ taskId, error }, 'Could not close the task browser network bridge'),
							)
					})
					const attachments: Attachments = {
						unwatch: () => undefined,
						screencast: null,
						diagnosticsPending: false,
					}
					entries.set(taskId, { state: 'running', browser, bridge, attachments })
					yield* attach(taskId, browser, attachments)
					yield* Effect.logInfo('Task browser started').pipe(Effect.annotateLogs({ taskId, sandbox }))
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
					// Stop ends any lease; agent calls waiting on the user find the browser stopped.
					yield* replaceLease(taskId, undefined)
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
				return runningStatus(taskId, entry.browser)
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
