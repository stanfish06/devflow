import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'

import { DaemonApiLive } from '../../src/effects/services/daemon-api/daemon-api.layer'
import { DaemonApi } from '../../src/effects/services/daemon-api/daemon-api.service'
import { createMockORPCClient } from '../mocks/orpc-client.mock'

describe('DaemonApi', () => {
	it('allows one retry when ensuring a conversation stream', async () => {
		const ensureStreamHydrated = vi.fn(async () => ({ streams: [] }))
		const client = createMockORPCClient({ sessions: { ensureStreamHydrated } })
		const input = { sessionId: '019550cd-e554-7000-8000-000000000001' }

		await Effect.runPromise(
			Effect.gen(function* () {
				const api = yield* DaemonApi
				yield* api.ensureConversationStream(input)
			}).pipe(Effect.provide(DaemonApiLive(client))),
		)

		expect(ensureStreamHydrated).toHaveBeenCalledWith(input, {
			signal: expect.any(AbortSignal),
			context: { retry: 1 },
		})
	})
	it('reuses its UUIDv7 across executions after an ambiguous write', async () => {
		const create = vi.fn().mockRejectedValueOnce(new Error('lost acknowledgement')).mockResolvedValue({})
		const client = createMockORPCClient({ sessions: { events: { create } } })
		await Effect.runPromise(
			Effect.gen(function* () {
				const api = yield* DaemonApi
				const write = api.createConversationEvent({
					sessionId: crypto.randomUUID(),
					codingAgentSessionId: 'a',
					eventType: 'message',
					role: 'user',
					content: 'hello',
				})
				yield* Effect.ignore(write)
				yield* write
			}).pipe(Effect.provide(DaemonApiLive(client))),
		)
		const [first, second] = create.mock.calls
		expect(first![0].eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
		expect(first![0]).toEqual(second![0])
	})

	it('passes the server conflict message and code through the worker effect', async () => {
		const orchestrate = vi
			.fn()
			.mockRejectedValue(Object.assign(new Error('Key already has a different prompt'), { code: 'CONFLICT' }))
		const client = createMockORPCClient({ workers: { orchestrate } })
		await expect(
			Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* DaemonApi
					return yield* api.orchestrateWorker({ sessionId: crypto.randomUUID(), action: { kind: 'list' } })
				}).pipe(Effect.provide(DaemonApiLive(client))),
			),
		).rejects.toThrow('CONFLICT: Key already has a different prompt')
	})
})
