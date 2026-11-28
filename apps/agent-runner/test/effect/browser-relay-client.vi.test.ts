import type { BrowserCommand, BrowserEvent, BrowserHostCommand } from '@devflow/api-contract/lib/browser'
import { describe, expect, it } from '@effect/vitest'
import { type Duration, Effect, Fiber, Layer, PubSub, Stream } from 'effect'

import { type BrowserRelayTransport, runBrowserRelayClient } from '@/browser/relay-client'
import { BrowserService, type TaskBrowserStatus } from '@/effects/services/browser/browser.service'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const OTHER_TASK_ID = '0196a7b2-5c1e-7000-8000-00000000c3d4'

/** An async iterable the test feeds by hand, like an SSE stream. */
class Feed<T> implements AsyncIterable<T> {
	private readonly values: T[] = []
	private waiter: ((result: IteratorResult<T>) => void) | null = null
	private failWaiter: ((error: unknown) => void) | null = null
	private failure: unknown = undefined
	private ended = false
	returned = false

	push(value: T) {
		if (this.waiter) {
			const resolve = this.waiter
			this.waiter = null
			this.failWaiter = null
			resolve({ done: false, value })
		} else this.values.push(value)
	}

	fail(error: unknown) {
		this.failure = error
		this.failWaiter?.(error)
	}

	end() {
		this.ended = true
		this.waiter?.({ done: true, value: undefined })
	}

	[Symbol.asyncIterator](): AsyncIterator<T> {
		return {
			next: () => {
				const value = this.values.shift()
				if (value !== undefined) return Promise.resolve({ done: false, value })
				if (this.failure !== undefined) return Promise.reject(this.failure)
				if (this.ended) return Promise.resolve({ done: true, value: undefined })
				return new Promise((resolve, reject) => {
					this.waiter = resolve
					this.failWaiter = reject
				})
			},
			return: () => {
				this.returned = true
				return Promise.resolve({ done: true, value: undefined })
			},
		}
	}
}

/** The API side: each `commands` call takes the next scripted stream, or fails when none is left. */
function makeFakeTransport() {
	const streams: Array<Feed<BrowserHostCommand> | Error> = []
	const published: BrowserEvent[][] = []
	/** The live task ids each connection named, in order. */
	const liveOnConnect: string[][] = []
	let connects = 0
	let failPublish = false
	const transport: BrowserRelayTransport = {
		commands: async (liveTaskIds) => {
			connects += 1
			liveOnConnect.push([...liveTaskIds])
			const next = streams.shift()
			if (next === undefined || next instanceof Error) throw next ?? new Error('connection refused')
			return next
		},
		publish: async (events) => {
			if (failPublish) throw new Error('API unavailable')
			published.push([...events])
		},
	}
	return {
		transport,
		published,
		liveOnConnect,
		connects: () => connects,
		queueStream: () => {
			const feed = new Feed<BrowserHostCommand>()
			streams.push(feed)
			return feed
		},
		queueFailure: (error = new Error('connection refused')) => {
			streams.push(error)
		},
		failPublishes: (fail: boolean) => {
			failPublish = fail
		},
	}
}

/** A BrowserService whose events the test publishes, recording start and stop. */
const makeFakeBrowser = Effect.gen(function* () {
	const events = yield* PubSub.unbounded<BrowserEvent>()
	const calls: string[] = []
	const running: TaskBrowserStatus[] = []
	/** Makes each input batch take this long, to show later commands wait their turn. */
	let userActionDelay: Duration.Input | undefined
	const service = BrowserService.of({
		start: (taskId) =>
			Effect.sync(() => {
				calls.push(`start ${taskId}`)
				return { state: 'running' as const }
			}),
		restart: (taskId) =>
			Effect.sync(() => {
				calls.push(`restart ${taskId}`)
				return { state: 'running' as const }
			}),
		stop: (taskId) => Effect.sync(() => void calls.push(`stop ${taskId}`)),
		purge: () => Effect.die('unused'),
		storedTaskIds: Effect.succeed([]),
		status: () => Effect.succeed({ state: 'stopped' as const }),
		page: () => Effect.die('unused'),
		withAgentLease: () => Effect.die('unused'),
		turnEnded: () => Effect.void,
		takeControl: (taskId) => Effect.sync(() => void calls.push(`take-control ${taskId}`)),
		releaseControl: (taskId) => Effect.sync(() => void calls.push(`release-control ${taskId}`)),
		userAction: (taskId, action) =>
			Effect.gen(function* () {
				if (action.type === 'input' && userActionDelay !== undefined) yield* Effect.sleep(userActionDelay)
				calls.push(`${action.type} ${taskId}`)
				return 'done' as const
			}),
		stopAll: Effect.void,
		list: Effect.sync(() => [...running]),
		events: Stream.fromPubSub(events),
	})
	return {
		layer: Layer.succeed(BrowserService, service),
		calls,
		running,
		emit: (event: BrowserEvent) => PubSub.publishUnsafe(events, event),
		slowInput: (delay: Duration.Input) => {
			userActionDelay = delay
		},
	}
})

const FAST = {
	flushInterval: '5 millis',
	reconnectDelay: '10 millis',
	maxReconnectDelay: '40 millis',
	enabledPollInterval: '10 millis',
	statusRefreshInterval: '1 hour',
	publishPause: '30 millis',
} as const

const waitUntil = (check: () => boolean, what: string) =>
	Effect.gen(function* () {
		for (let attempt = 0; attempt < 200; attempt++) {
			if (check()) return
			yield* Effect.sleep('5 millis')
		}
		throw new Error(`Timed out waiting for ${what}`)
	})

describe('browser relay client', () => {
	it.live('carries out start, stop and restart commands from the command stream', () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			const api = makeFakeTransport()
			const feed = api.queueStream()
			const client = yield* runBrowserRelayClient({
				...FAST,
				transport: api.transport,
				enabled: Effect.succeed(true),
			}).pipe(Effect.provide(browser.layer), Effect.forkScoped)

			feed.push({ taskId: TASK_ID, command: { type: 'start' } })
			feed.push({ taskId: OTHER_TASK_ID, command: { type: 'stop' } })
			feed.push({ taskId: TASK_ID, command: { type: 'restart' } })
			yield* waitUntil(() => browser.calls.length === 3, 'every command')
			expect(browser.calls).toEqual([`start ${TASK_ID}`, `stop ${OTHER_TASK_ID}`, `restart ${TASK_ID}`])

			yield* Fiber.interrupt(client)
			expect(feed.returned).toBe(true)
		}).pipe(Effect.scoped),
	)

	it.live("runs each task's pane commands in order, while start and stop run on their own", () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			browser.slowInput('30 millis')
			const api = makeFakeTransport()
			const feed = api.queueStream()
			yield* runBrowserRelayClient({ ...FAST, transport: api.transport, enabled: Effect.succeed(true) }).pipe(
				Effect.provide(browser.layer),
				Effect.forkScoped,
			)

			const input: BrowserCommand = { type: 'input', events: [{ type: 'text', text: 'hi' }] }
			feed.push({ taskId: TASK_ID, command: { type: 'take-control' } })
			feed.push({ taskId: TASK_ID, command: input })
			feed.push({ taskId: TASK_ID, command: { type: 'navigate', url: 'http://localhost:5173/' } })
			feed.push({ taskId: TASK_ID, command: { type: 'release-control' } })
			// Another task's commands, and lifecycle commands, do not wait behind the slow input.
			feed.push({ taskId: OTHER_TASK_ID, command: { type: 'reload' } })
			feed.push({ taskId: TASK_ID, command: { type: 'stop' } })
			yield* waitUntil(() => browser.calls.length === 6, 'every command')
			expect(browser.calls.filter((call) => call.endsWith(TASK_ID) && !call.startsWith('stop'))).toEqual([
				`take-control ${TASK_ID}`,
				`input ${TASK_ID}`,
				`navigate ${TASK_ID}`,
				`release-control ${TASK_ID}`,
			])
			expect(browser.calls.indexOf(`reload ${OTHER_TASK_ID}`)).toBeLessThan(
				browser.calls.indexOf(`input ${TASK_ID}`),
			)
			expect(browser.calls.indexOf(`stop ${TASK_ID}`)).toBeLessThan(browser.calls.indexOf(`input ${TASK_ID}`))
		}).pipe(Effect.scoped),
	)

	it.live('reconnects with backoff after the stream fails or ends, and republishes statuses on connect', () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			browser.running.push({ taskId: TASK_ID, status: { state: 'running', url: 'http://localhost:5173/' } })
			const api = makeFakeTransport()
			const first = api.queueStream()
			api.queueFailure()
			const second = api.queueStream()
			yield* runBrowserRelayClient({ ...FAST, transport: api.transport, enabled: Effect.succeed(true) }).pipe(
				Effect.provide(browser.layer),
				Effect.forkScoped,
			)

			yield* waitUntil(() => api.connects() === 1, 'the first connection')
			first.fail(new Error('socket hang up'))
			// One refused attempt, then the second stream.
			yield* waitUntil(() => api.connects() === 3, 'the reconnect')
			second.push({ taskId: TASK_ID, command: { type: 'stop' } })
			yield* waitUntil(() => browser.calls.length === 1, 'the command on the new stream')
			expect(browser.calls).toEqual([`stop ${TASK_ID}`])

			// Each connection names the browsers that still run, so the API forgets only the others.
			expect(api.liveOnConnect).toEqual([[TASK_ID], [TASK_ID], [TASK_ID]])
			// The API may have restarted and forgotten every status: each connection republishes them.
			yield* waitUntil(() => api.published.flat().length >= 2, 'the republished statuses')
			expect(api.published.flat().slice(0, 2)).toEqual([
				{ type: 'status', taskId: TASK_ID, status: { state: 'running', url: 'http://localhost:5173/' } },
				{ type: 'status', taskId: TASK_ID, status: { state: 'running', url: 'http://localhost:5173/' } },
			])

			// A stream that ends cleanly is reconnected too.
			const third = api.queueStream()
			second.end()
			yield* waitUntil(() => api.connects() === 4, 'the reconnect after a clean end')
			third.push({ taskId: TASK_ID, command: { type: 'start' } })
			yield* waitUntil(() => browser.calls.length === 2, 'the command on the third stream')
		}).pipe(Effect.scoped),
	)

	it.live('takes no commands while the agent browser is off', () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			const api = makeFakeTransport()
			api.queueStream()
			let enabled = false
			yield* runBrowserRelayClient({
				...FAST,
				transport: api.transport,
				enabled: Effect.sync(() => enabled),
			}).pipe(Effect.provide(browser.layer), Effect.forkScoped)

			yield* Effect.sleep('50 millis')
			expect(api.connects()).toBe(0)
			enabled = true
			yield* waitUntil(() => api.connects() === 1, 'the connection once enabled')
		}).pipe(Effect.scoped),
	)

	it.live('publishes status changes in order and only the newest frame of each task per tick', () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			const api = makeFakeTransport()
			api.queueStream()
			// A slow API: the first publish holds the next tick until it answers.
			let release: () => void = () => undefined
			const firstPublish = new Promise<void>((resolve) => {
				release = resolve
			})
			const published: BrowserEvent[][] = []
			const transport: BrowserRelayTransport = {
				...api.transport,
				publish: async (events) => {
					published.push([...events])
					if (published.length === 1) await firstPublish
				},
			}
			yield* runBrowserRelayClient({ ...FAST, transport, enabled: Effect.succeed(false) }).pipe(
				Effect.provide(browser.layer),
				Effect.forkScoped,
			)
			yield* Effect.sleep('20 millis')

			const frame = (taskId: string, seq: number): BrowserEvent => ({
				type: 'frame',
				taskId,
				jpegBase64: `frame-${seq}`,
				width: 1280,
				height: 800,
				seq,
			})
			browser.emit({ type: 'status', taskId: TASK_ID, status: { state: 'starting' } })
			yield* waitUntil(() => published.length === 1, 'the first publish')

			browser.emit({ type: 'status', taskId: TASK_ID, status: { state: 'running' } })
			browser.emit(frame(TASK_ID, 0))
			browser.emit(frame(OTHER_TASK_ID, 0))
			browser.emit(frame(TASK_ID, 1))
			browser.emit(frame(TASK_ID, 2))
			yield* Effect.sleep('20 millis')
			release()
			yield* waitUntil(() => published.length === 2, 'the second publish')

			expect(published[1]).toEqual([
				{ type: 'status', taskId: TASK_ID, status: { state: 'running' } },
				frame(OTHER_TASK_ID, 0),
				frame(TASK_ID, 2),
			])
		}).pipe(Effect.scoped),
	)

	it.live('keeps status changes through a failed publish and drops the stale frames', () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			const api = makeFakeTransport()
			yield* runBrowserRelayClient({ ...FAST, transport: api.transport, enabled: Effect.succeed(false) }).pipe(
				Effect.provide(browser.layer),
				Effect.forkScoped,
			)
			yield* Effect.sleep('20 millis')

			api.failPublishes(true)
			browser.emit({ type: 'status', taskId: TASK_ID, status: { state: 'running' } })
			browser.emit({ type: 'frame', taskId: TASK_ID, jpegBase64: 'stale', width: 1, height: 1, seq: 0 })
			yield* Effect.sleep('20 millis')
			api.failPublishes(false)
			yield* waitUntil(() => api.published.length > 0, 'the retried publish')
			expect(api.published.flat()).toEqual([{ type: 'status', taskId: TASK_ID, status: { state: 'running' } }])
		}).pipe(Effect.scoped),
	)

	it.live("republishes each running browser's status with its last frame, for watchers of a still page", () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			browser.running.push({ taskId: TASK_ID, status: { state: 'running', url: 'about:blank' } })
			const api = makeFakeTransport()
			yield* runBrowserRelayClient({
				...FAST,
				statusRefreshInterval: '30 millis',
				transport: api.transport,
				enabled: Effect.succeed(false),
			}).pipe(Effect.provide(browser.layer), Effect.forkScoped)
			yield* Effect.sleep('10 millis')
			const lastFrame: BrowserEvent = {
				type: 'frame',
				taskId: TASK_ID,
				jpegBase64: 'still',
				width: 1280,
				height: 800,
				seq: 7,
			}
			browser.emit({ ...lastFrame, jpegBase64: 'older', seq: 6 })
			browser.emit(lastFrame)
			yield* waitUntil(() => api.published.length > 0, 'the frame')
			api.published.length = 0

			yield* waitUntil(() => api.published.flat().length >= 2, 'the refresh')
			expect(api.published.flat().slice(0, 2)).toEqual([
				{ type: 'status', taskId: TASK_ID, status: { state: 'running', url: 'about:blank' } },
				lastFrame,
			])
		}).pipe(Effect.scoped),
	)

	it.live('sends the last statuses when it shuts down', () =>
		Effect.gen(function* () {
			const browser = yield* makeFakeBrowser
			const api = makeFakeTransport()
			const client = yield* runBrowserRelayClient({
				...FAST,
				flushInterval: '1 hour',
				transport: api.transport,
				enabled: Effect.succeed(false),
			}).pipe(Effect.provide(browser.layer), Effect.forkScoped)
			yield* Effect.sleep('20 millis')
			// The first tick ran at startup with nothing to send; the next is an hour away.
			browser.emit({ type: 'status', taskId: TASK_ID, status: { state: 'stopped' } })
			yield* Effect.sleep('10 millis')

			yield* Fiber.interrupt(client)
			expect(api.published.flat()).toEqual([{ type: 'status', taskId: TASK_ID, status: { state: 'stopped' } }])
		}).pipe(Effect.scoped),
	)
})
