/**
 * The task browser relay. Daemons publish their task browsers' status and frames; watchers of a
 * task receive them. Users' commands go the other way, to the daemon of the task's host. Nothing
 * is stored except each task's last status and last frame, which expire unless the daemon
 * refreshes them. The frame matters: Chromium sends one only when the page repaints, so a watcher
 * who arrives at a still page would otherwise see nothing.
 *
 * A backend moves raw messages between API instances (Redis) or within one (memory); this module
 * holds the channel layout, encoding and ordering rules both share.
 */
import {
	BROWSER_STOPPED_STATUS,
	type BrowserEvent,
	BrowserEventSchema,
	type BrowserHostCommand,
	BrowserHostCommandSchema,
	type BrowserStatus,
	BrowserStatusSchema,
} from '@devflow/api-contract/lib/browser'
import { Context, Data, Effect, Queue, type Scope, Stream } from 'effect'

export class BrowserRelayError extends Data.TaggedError('BrowserRelayError')<{
	readonly operation: string
	readonly cause: unknown
}> {
	override get message() {
		return `Browser relay ${this.operation} failed`
	}
}

/** A last status or frame lives this long unless the daemon publishes it again; daemons refresh every minute. */
export const BROWSER_RELAY_TTL_SECONDS = 180

/** Messages a slow watcher may fall behind by before the oldest are dropped. Frames dominate. */
const SUBSCRIBER_BUFFER = 64

export const browserTaskChannel = (taskId: string) => `browser:task:${taskId}`
export const browserHostChannel = (hostId: string) => `browser:host:${hostId}`
export const browserStatusKey = (taskId: string) => `browser:status:${taskId}`
export const browserFrameKey = (taskId: string) => `browser:frame:${taskId}`

/**
 * Moves raw messages and keeps expiring values. `subscribe` resolves once messages on the channel
 * will arrive; `set` with null deletes.
 */
export interface BrowserRelayBackend {
	readonly publish: (channel: string, message: string) => Effect.Effect<number, BrowserRelayError>
	readonly subscribe: (
		channel: string,
		onMessage: (message: string) => void,
	) => Effect.Effect<void, BrowserRelayError, Scope.Scope>
	readonly set: (key: string, value: string | null) => Effect.Effect<void, BrowserRelayError>
	readonly get: (key: string) => Effect.Effect<string | null, BrowserRelayError>
}

export interface BrowserRelayShape {
	/** Fans an event out to the task's watchers. A status event also becomes the task's last status. */
	readonly publish: (event: BrowserEvent) => Effect.Effect<void, BrowserRelayError>
	/** The task's last published status, or null when none is known. */
	readonly lastStatus: (taskId: string) => Effect.Effect<BrowserStatus | null, BrowserRelayError>
	/**
	 * The task's events from now on, led by its last known status (`stopped` when none is known)
	 * and, while it runs, its last frame.
	 */
	readonly watchTask: (taskId: string) => Stream.Stream<BrowserEvent, BrowserRelayError>
	/** True when some daemon was listening for the host. */
	readonly sendCommand: (hostId: string, command: BrowserHostCommand) => Effect.Effect<boolean, BrowserRelayError>
	readonly subscribeHost: (hostId: string) => Stream.Stream<BrowserHostCommand, BrowserRelayError>
}

export class BrowserRelay extends Context.Service<BrowserRelay, BrowserRelayShape>()('BrowserRelay') {}

const decodeWith =
	<A>(schema: { safeParse: (value: unknown) => { success: true; data: A } | { success: false } }) =>
	(raw: string): A | undefined => {
		try {
			const parsed = schema.safeParse(JSON.parse(raw))
			return parsed.success ? parsed.data : undefined
		} catch {
			return undefined
		}
	}

const decodeEvent = decodeWith<BrowserEvent>(BrowserEventSchema)
const decodeCommand = decodeWith<BrowserHostCommand>(BrowserHostCommandSchema)
const decodeStatus = decodeWith<BrowserStatus>(BrowserStatusSchema)

export const makeBrowserRelay = (backend: BrowserRelayBackend): BrowserRelayShape => {
	const lastStatus = (taskId: string) =>
		backend
			.get(browserStatusKey(taskId))
			.pipe(Effect.map((raw) => (raw === null ? null : (decodeStatus(raw) ?? null))))

	const lastFrame = (taskId: string) =>
		backend.get(browserFrameKey(taskId)).pipe(
			Effect.map((raw) => {
				const event = raw === null ? undefined : decodeEvent(raw)
				return event?.type === 'frame' && event.taskId === taskId ? event : null
			}),
		)

	const publish = (event: BrowserEvent) =>
		Effect.gen(function* () {
			const message = JSON.stringify(event)
			if (event.type === 'status') {
				// A stopped browser needs no record: an unknown status already reads as stopped.
				const stored = event.status.state === 'stopped' && !event.status.error ? null : event.status
				yield* backend.set(browserStatusKey(event.taskId), stored === null ? null : JSON.stringify(stored))
				if (event.status.state !== 'running') yield* backend.set(browserFrameKey(event.taskId), null)
			} else {
				yield* backend.set(browserFrameKey(event.taskId), message)
			}
			yield* backend.publish(browserTaskChannel(event.taskId), message)
		})

	const watchTask = (taskId: string) =>
		Stream.callback<BrowserEvent, BrowserRelayError>(
			(queue) =>
				Effect.gen(function* () {
					// Events that arrive while the last status is read wait behind it.
					let held: BrowserEvent[] | null = []
					yield* backend.subscribe(browserTaskChannel(taskId), (raw) => {
						const event = decodeEvent(raw)
						if (event === undefined || event.taskId !== taskId) return
						if (held === null) Queue.offerUnsafe(queue, event)
						else held.push(event)
					})
					const status = (yield* lastStatus(taskId)) ?? BROWSER_STOPPED_STATUS
					Queue.offerUnsafe(queue, { type: 'status', taskId, status })
					const frame = status.state === 'running' ? yield* lastFrame(taskId) : null
					if (frame !== null) Queue.offerUnsafe(queue, frame)
					for (const event of held) Queue.offerUnsafe(queue, event)
					held = null
				}),
			{ bufferSize: SUBSCRIBER_BUFFER, strategy: 'sliding' },
		)

	const sendCommand = (hostId: string, command: BrowserHostCommand) =>
		backend
			.publish(browserHostChannel(hostId), JSON.stringify(command))
			.pipe(Effect.map((receivers) => receivers > 0))

	const subscribeHost = (hostId: string) =>
		Stream.callback<BrowserHostCommand, BrowserRelayError>(
			(queue) =>
				backend.subscribe(browserHostChannel(hostId), (raw) => {
					const command = decodeCommand(raw)
					if (command !== undefined) Queue.offerUnsafe(queue, command)
				}),
			{ bufferSize: SUBSCRIBER_BUFFER, strategy: 'sliding' },
		)

	return { publish, lastStatus, watchTask, sendCommand, subscribeHost }
}
