/**
 * The daemon's end of the task browser relay. It publishes every task browser's status changes and
 * screencast frames to the API, whether the agent or the user drives the browser, and it carries
 * out the users' commands from the API's long-lived command stream.
 *
 * Publishing is batched: each tick sends the status changes in order plus only the newest frame
 * per task, and the next tick waits for the previous send, so a slow API sees fewer frames rather
 * than a growing backlog. Each running browser's status and last frame are also republished every
 * minute and on every reconnect, because the API keeps them only briefly and forgets them when it
 * restarts, and a still page sends no new frame for a watcher who arrives later.
 *
 * Start, restart and stop run on their own, since a start can take a minute. Everything else the user does
 * from the pane (navigation, input, taking and handing back control) runs in order per task, so a
 * click lands after the move before it.
 */
import { BROWSER_LIVE_TASKS_MAX } from '@devflow/api-contract/daemon/browser/commands'
import type { BrowserCommand, BrowserEvent, BrowserHostCommand } from '@devflow/api-contract/lib/browser'
import { Clock, Data, Duration, Effect, Exit, Queue, Stream } from 'effect'

import { BrowserService } from '@/effects/services/browser/browser.service'
import type { ORPCClient } from '@/orpc/client'

export interface BrowserRelayTransport {
	/**
	 * The host's command stream. It ends or throws when the connection drops. Opening it clears the
	 * statuses the API remembers for this host's browsers other than `liveTaskIds`, so a daemon that
	 * restarted leaves none of its old browsers reading as running or crashed.
	 */
	readonly commands: (
		liveTaskIds: ReadonlyArray<string>,
		signal: AbortSignal,
	) => Promise<AsyncIterable<BrowserHostCommand>>
	readonly publish: (events: ReadonlyArray<BrowserEvent>, signal: AbortSignal) => Promise<void>
}

export interface BrowserRelayClientOptions {
	readonly transport: BrowserRelayTransport
	/** Whether the user has the agent browser on. Commands are taken only while it is. */
	readonly enabled: Effect.Effect<boolean>
	readonly flushInterval?: Duration.Input
	readonly statusRefreshInterval?: Duration.Input
	readonly enabledPollInterval?: Duration.Input
	/** The first reconnect delay; each failed attempt doubles it, up to `maxReconnectDelay`. */
	readonly reconnectDelay?: Duration.Input
	readonly maxReconnectDelay?: Duration.Input
	readonly publishTimeout?: Duration.Input
	/** After a failed publish, frames wait this long before the next try; statuses are kept. */
	readonly publishPause?: Duration.Input
}

/** The command stream could not be opened, or dropped. */
export class BrowserRelayConnectionError extends Data.TaggedError('BrowserRelayConnectionError')<{
	readonly cause: unknown
}> {}

/** The contract's batch limit. */
const PUBLISH_BATCH = 64
/** Statuses waiting while the API is unreachable; the minute refresh replaces any dropped. */
const MAX_PENDING = 512
const FINAL_FLUSH_TIMEOUT = Duration.seconds(2)
/** A pane command that takes longer than this is abandoned, so the task's later ones still run. */
const PANE_COMMAND_TIMEOUT = Duration.seconds(10)

type LifecycleCommand = Extract<BrowserCommand, { readonly type: 'start' | 'restart' | 'stop' }>
type PaneCommand = Exclude<BrowserCommand, LifecycleCommand>

const isLifecycle = (command: BrowserCommand): command is LifecycleCommand =>
	command.type === 'start' || command.type === 'restart' || command.type === 'stop'

export const makeOrpcBrowserRelayTransport = (orpc: ORPCClient): BrowserRelayTransport => ({
	// The relay retries on its own schedule, so the client's retry plugin stays out of it.
	commands: (liveTaskIds, signal) =>
		orpc.browser.commands({ liveTaskIds: [...liveTaskIds] }, { signal, context: { retry: 0 } }),
	publish: async (events, signal) => {
		await orpc.browser.publish({ events: [...events] }, { signal, context: { retry: 0 } })
	},
})

/** Runs until interrupted; it never fails. */
export const runBrowserRelayClient = (options: BrowserRelayClientOptions) =>
	Effect.gen(function* () {
		const browser = yield* BrowserService
		const { transport } = options
		const flushInterval = Duration.fromInputUnsafe(options.flushInterval ?? Duration.millis(100))
		const statusRefreshInterval = Duration.fromInputUnsafe(options.statusRefreshInterval ?? Duration.minutes(1))
		const enabledPollInterval = Duration.fromInputUnsafe(options.enabledPollInterval ?? Duration.minutes(1))
		const reconnectDelay = Duration.toMillis(
			Duration.fromInputUnsafe(options.reconnectDelay ?? Duration.seconds(1)),
		)
		const maxReconnectDelay = Duration.toMillis(
			Duration.fromInputUnsafe(options.maxReconnectDelay ?? Duration.seconds(30)),
		)
		const publishTimeout = Duration.fromInputUnsafe(options.publishTimeout ?? Duration.seconds(10))
		const publishPause = Duration.toMillis(Duration.fromInputUnsafe(options.publishPause ?? Duration.seconds(5)))
		const scope = yield* Effect.scope

		// Outgoing events. A newer frame of a task replaces its older one.
		const pending: BrowserEvent[] = []
		const lastFrames = new Map<string, BrowserEvent>()
		const remember = (event: BrowserEvent) => {
			if (event.type === 'frame') lastFrames.set(event.taskId, event)
			else if (event.status.state !== 'running') lastFrames.delete(event.taskId)
		}
		const enqueue = (event: BrowserEvent) => {
			if (event.type === 'frame') {
				const older = pending.findIndex((queued) => queued.type === 'frame' && queued.taskId === event.taskId)
				if (older !== -1) pending.splice(older, 1)
			}
			pending.push(event)
			if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
		}

		let pausedUntil = 0
		const flush = Effect.gen(function* () {
			if (pending.length === 0) return
			const now = yield* Clock.currentTimeMillis
			if (now < pausedUntil) return
			const batch = pending.splice(0, PUBLISH_BATCH)
			const sent = yield* Effect.tryPromise((signal) => transport.publish(batch, signal)).pipe(
				Effect.timeout(publishTimeout),
				Effect.exit,
			)
			if (Exit.isSuccess(sent)) return
			pausedUntil = now + publishPause
			// Statuses go back to the front; the frames are stale by the next try.
			pending.unshift(...batch.filter((event) => event.type === 'status'))
			if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
			yield* Effect.logWarning('Could not publish task browser events; retrying shortly').pipe(
				Effect.annotateLogs({ cause: sent.cause }),
			)
		})

		const republishStatuses = browser.list.pipe(
			Effect.tap((browsers) =>
				Effect.sync(() => {
					for (const { taskId, status } of browsers) {
						enqueue({ type: 'status', taskId, status })
						const frame = status.state === 'running' ? lastFrames.get(taskId) : undefined
						if (frame !== undefined) enqueue(frame)
					}
				}),
			),
		)

		const lifecycle = (taskId: string, command: LifecycleCommand) => {
			switch (command.type) {
				case 'start':
					return browser.start(taskId)
				case 'restart':
					return browser.restart(taskId)
				case 'stop':
					return browser.stop(taskId)
			}
		}

		const runLifecycle = (taskId: string, command: LifecycleCommand) =>
			// A failed start already reads as a stopped status with its reason; the log is for us.
			Effect.logInfo('Task browser command received').pipe(
				Effect.annotateLogs({ taskId, command: command.type }),
				Effect.andThen(lifecycle(taskId, command)),
				Effect.catchCause((cause) =>
					Effect.logWarning('Task browser command failed').pipe(
						Effect.annotateLogs({ taskId, command: command.type, cause }),
					),
				),
				// A start can take a minute (the first one downloads Chromium); later commands do not wait.
				Effect.forkIn(scope),
				Effect.asVoid,
			)

		const runPaneCommand = (taskId: string, command: PaneCommand) => {
			const action = (() => {
				switch (command.type) {
					case 'take-control':
						return browser.takeControl(taskId).pipe(Effect.as('done'))
					case 'release-control':
						return browser.releaseControl(taskId).pipe(Effect.as('done'))
					default:
						return browser.userAction(taskId, command)
				}
			})()
			return action.pipe(
				Effect.timeout(PANE_COMMAND_TIMEOUT),
				Effect.tap((outcome) =>
					outcome === 'done' || command.type === 'input'
						? Effect.void
						: Effect.logDebug('Task browser command not carried out').pipe(
								Effect.annotateLogs({ taskId, command: command.type, outcome }),
							),
				),
				Effect.catchCause((cause) =>
					Effect.logWarning('Task browser command failed').pipe(
						Effect.annotateLogs({ taskId, command: command.type, cause }),
					),
				),
			)
		}

		// One queue per task, worked in order.
		const paneQueues = new Map<string, Queue.Queue<PaneCommand>>()
		const paneQueue = (taskId: string) =>
			Effect.gen(function* () {
				const existing = paneQueues.get(taskId)
				if (existing !== undefined) return existing
				const queue = yield* Queue.unbounded<PaneCommand>()
				paneQueues.set(taskId, queue)
				yield* Queue.take(queue).pipe(
					Effect.flatMap((command) => runPaneCommand(taskId, command)),
					Effect.forever,
					Effect.forkIn(scope),
				)
				return queue
			})

		const handle = (message: BrowserHostCommand) => {
			const { taskId, command } = message
			if (isLifecycle(command)) return runLifecycle(taskId, command)
			return paneQueue(taskId).pipe(
				Effect.flatMap((queue) => Queue.offer(queue, command)),
				Effect.asVoid,
			)
		}

		/** One connection: true once the stream opened, whatever ended it. */
		const consume = (onConnected: () => void) =>
			Effect.gen(function* () {
				const controller = yield* Effect.acquireRelease(
					Effect.sync(() => new AbortController()),
					(abort) => Effect.sync(() => abort.abort()),
				)
				// The browsers this daemon runs now; the API forgets the statuses of the rest.
				const live = (yield* browser.list).map((entry) => entry.taskId).slice(0, BROWSER_LIVE_TASKS_MAX)
				const commands = yield* Effect.tryPromise({
					try: () => transport.commands(live, controller.signal),
					catch: (cause) => new BrowserRelayConnectionError({ cause }),
				})
				onConnected()
				yield* Effect.logInfo('Connected to the task browser relay')
				yield* republishStatuses
				yield* Stream.fromAsyncIterable(commands, (cause) => new BrowserRelayConnectionError({ cause })).pipe(
					Stream.runForEach(handle),
				)
			}).pipe(Effect.scoped)

		const commandLoop = Effect.gen(function* () {
			let failures = 0
			while (true) {
				const enabled = yield* options.enabled
				if (!enabled) {
					yield* Effect.sleep(enabledPollInterval)
					continue
				}
				let connected = false
				const ended = yield* consume(() => {
					connected = true
				}).pipe(Effect.exit)
				failures = connected ? 0 : failures + 1
				if (Exit.isFailure(ended)) {
					yield* Effect.logWarning('The task browser command stream dropped; reconnecting').pipe(
						Effect.annotateLogs({ cause: ended.cause, failures }),
					)
				}
				yield* Effect.sleep(Duration.millis(Math.min(reconnectDelay * 2 ** failures, maxReconnectDelay)))
			}
		})

		// Events published while the client shuts down (the last `stopped`s) get one more chance.
		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				pausedUntil = 0
				for (let round = 0; round < 3 && pending.length > 0; round++) yield* flush
			}).pipe(Effect.timeoutOption(FINAL_FLUSH_TIMEOUT), Effect.ignore),
		)
		yield* browser.events.pipe(
			Stream.runForEach((event) =>
				Effect.sync(() => {
					remember(event)
					enqueue(event)
				}),
			),
			Effect.forkIn(scope),
		)
		yield* Effect.forever(Effect.andThen(flush, Effect.sleep(flushInterval))).pipe(Effect.forkIn(scope))
		yield* Effect.forever(Effect.andThen(Effect.sleep(statusRefreshInterval), republishStatuses)).pipe(
			Effect.forkIn(scope),
		)
		return yield* commandLoop
	}).pipe(Effect.scoped, Effect.withSpan('browser.relay_client'))
