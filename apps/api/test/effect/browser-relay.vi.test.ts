import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { getExternalTestServicesConfig } from '@devflow/test-fixtures/external-test-services'
import { Effect, Layer, ManagedRuntime } from 'effect'
import { afterAll, describe, expect, it } from 'vitest'

import { BrowserRelayMemoryLive } from '../../src/effects/services/browser-relay/browser-relay.memory'
import { BrowserRelayRedisLive } from '../../src/effects/services/browser-relay/browser-relay.redis'
import { BrowserRelay } from '../../src/effects/services/browser-relay/browser-relay.service'
import { streamToEventIterator } from '../../src/lib/event-iterator'
import { nextEvent, quietFor } from '../procedures/browser-relay-helpers'
import { requireExternalTestServices } from '../utils/external-test-services'

await requireExternalTestServices()

const backends: ReadonlyArray<readonly [string, Layer.Layer<BrowserRelay>]> = [
	['memory', BrowserRelayMemoryLive],
	['redis', BrowserRelayRedisLive(getExternalTestServicesConfig().kvUrl).pipe(Layer.orDie)],
]

describe.each(backends)('BrowserRelay over %s', (_, layer) => {
	const runtime = ManagedRuntime.make(layer)
	const open: Array<AsyncIterator<unknown>> = []
	afterAll(async () => {
		await Promise.all(open.map((iterator) => iterator.return?.()))
		await runtime.dispose()
	})

	const run = <A, E>(effect: Effect.Effect<A, E, BrowserRelay>) => runtime.runPromise(effect)
	const taskId = () => crypto.randomUUID()
	const watch = async (id: string) => {
		const iterator = await run(BrowserRelay.use((relay) => streamToEventIterator(relay.watchTask(id))))
		open.push(iterator)
		return iterator as AsyncIterator<BrowserEvent>
	}
	const HOST = `host-${crypto.randomUUID()}`
	const publish = (event: BrowserEvent, hostId = HOST) =>
		run(BrowserRelay.use((relay) => relay.publish(hostId, event)))
	const clearHost = (hostId: string, keep: ReadonlyArray<string> = []) =>
		run(BrowserRelay.use((relay) => relay.clearHost(hostId, keep)))

	it('leads a watch with the last status, then streams events in order', async () => {
		const id = taskId()
		await publish({ type: 'status', taskId: id, status: { state: 'running', url: 'about:blank' } })
		const events = await watch(id)
		expect(await nextEvent(events)).toEqual({
			type: 'status',
			taskId: id,
			status: { state: 'running', url: 'about:blank' },
		})

		const frames = [1, 2, 3].map((seq) => ({
			type: 'frame' as const,
			taskId: id,
			jpegBase64: `frame-${seq}`,
			width: 10,
			height: 10,
			seq,
		}))
		for (const frame of frames) await publish(frame)
		expect([await nextEvent(events), await nextEvent(events), await nextEvent(events)]).toEqual(frames)
	})

	it("leads a running browser's watch with its last frame, which a stop forgets", async () => {
		const id = taskId()
		const running = { type: 'status' as const, taskId: id, status: { state: 'running' as const } }
		const frame = (seq: number) => ({
			type: 'frame' as const,
			taskId: id,
			jpegBase64: `f${seq}`,
			width: 8,
			height: 5,
			seq,
		})
		await publish(running)
		await publish(frame(1))
		await publish(frame(2))

		const late = await watch(id)
		expect([await nextEvent(late), await nextEvent(late)]).toEqual([running, frame(2)])

		await publish({ type: 'status', taskId: id, status: { state: 'stopped' } })
		await publish(running)
		const after = await watch(id)
		expect(await nextEvent(after)).toEqual(running)
		// Over Redis, messages still in flight may reach the new watcher too; none is a frame.
		const more: unknown[] = []
		for (let next = await quietFor(after.next()); next !== 'quiet'; next = await quietFor(after.next()))
			more.push(next)
		expect(more.filter((event) => (event as BrowserEvent).type === 'frame')).toEqual([])
	})

	it('reads as stopped once the browser stops', async () => {
		const id = taskId()
		await publish({ type: 'status', taskId: id, status: { state: 'running' } })
		await publish({ type: 'status', taskId: id, status: { state: 'stopped' } })
		expect(await run(BrowserRelay.use((relay) => relay.lastStatus(id)))).toBeNull()
		const events = await watch(id)
		expect(await nextEvent(events)).toEqual({ type: 'status', taskId: id, status: { state: 'stopped' } })
	})

	it("clears a reconnecting host's statuses but the live ones, and tells their watchers", async () => {
		const hostId = `host-${crypto.randomUUID()}`
		const [gone, crashed, live, stopped, elsewhere] = [taskId(), taskId(), taskId(), taskId(), taskId()]
		const running = { state: 'running' as const, url: 'http://localhost:5173/' }
		await publish({ type: 'status', taskId: gone, status: running }, hostId)
		await publish({ type: 'frame', taskId: gone, jpegBase64: 'f', width: 8, height: 5, seq: 0 }, hostId)
		await publish(
			{ type: 'status', taskId: crashed, status: { state: 'crashed', error: 'Chromium exited.' } },
			hostId,
		)
		await publish({ type: 'status', taskId: live, status: running }, hostId)
		await publish({ type: 'status', taskId: stopped, status: running }, hostId)
		await publish({ type: 'status', taskId: stopped, status: { state: 'stopped' } }, hostId)
		await publish({ type: 'status', taskId: elsewhere, status: running }, `host-${crypto.randomUUID()}`)
		const watcher = await watch(gone)
		expect(await nextEvent(watcher, 'first status')).toEqual({ type: 'status', taskId: gone, status: running })
		expect((await nextEvent(watcher, 'last frame')).type).toBe('frame')

		const cleared = await clearHost(hostId, [live])
		expect([...cleared].sort()).toEqual([gone, crashed].sort())
		expect(await nextEvent(watcher, 'stopped')).toEqual({
			type: 'status',
			taskId: gone,
			status: { state: 'stopped' },
		})
		const lastStatus = (id: string) => run(BrowserRelay.use((relay) => relay.lastStatus(id)))
		expect(await lastStatus(gone)).toBeNull()
		expect(await lastStatus(crashed)).toBeNull()
		expect(await lastStatus(live)).toEqual(running)
		expect(await lastStatus(elsewhere)).toEqual(running)
		// A new watcher of the cleared browser gets no stale frame either. (Over Redis the stopped
		// message may still be in flight and reach it too.)
		const late = await watch(gone)
		expect(await nextEvent(late)).toEqual({ type: 'status', taskId: gone, status: { state: 'stopped' } })
		const more: unknown[] = []
		for (let next = await quietFor(late.next()); next !== 'quiet'; next = await quietFor(late.next()))
			more.push(next)
		expect(more.filter((event) => (event as BrowserEvent).type === 'frame')).toEqual([])

		// The live browser stays in the host's index: the next reconnect without it clears it.
		expect(await clearHost(hostId)).toEqual([live])
		expect(await clearHost(hostId)).toEqual([])
	})

	it('delivers a command to the host only while its daemon listens, even when the daemon left mid-wait', async () => {
		const hostId = `host-${crypto.randomUUID()}`
		const id = taskId()
		const send = () =>
			run(BrowserRelay.use((relay) => relay.sendCommand(hostId, { taskId: id, command: { type: 'start' } })))
		expect(await send()).toBe(false)

		const commands = await run(BrowserRelay.use((relay) => streamToEventIterator(relay.subscribeHost(hostId))))
		const received = commands.next()
		let delivered = false
		for (let attempt = 0; attempt < 50 && !delivered; attempt++) {
			delivered = await send()
			if (!delivered) await new Promise((resolve) => setTimeout(resolve, 20))
		}
		expect(delivered).toBe(true)
		expect((await received).value).toEqual({ taskId: id, command: { type: 'start' } })

		// The daemon disconnects while waiting for its next command: the subscription must end now.
		const waiting = commands.next()
		await commands.return?.()
		expect(await quietFor(waiting, 1_000)).toBe('quiet')
		expect(await send()).toBe(false)
	})
})
