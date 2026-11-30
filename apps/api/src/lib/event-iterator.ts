import { ORPCError } from '@orpc/server'
import { Effect, Stream } from 'effect'

/**
 * Serves a stream as an oRPC event iterator (server-sent events). When the client goes away, oRPC
 * calls `return`, which interrupts the stream and runs its finalizers even while a `next` is
 * waiting for an event. (An async generator would queue that `return` behind the pending `next`,
 * keeping a quiet subscription open after its client left.) A failure mid-stream reaches the
 * client as SERVICE_UNAVAILABLE, so it reconnects instead of reporting a server bug. The services
 * the stream needs come from the procedure that serves it.
 */
export const streamToEventIterator = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
	Stream.toAsyncIterableEffect(stream).pipe(
		Effect.map((iterable): AsyncIteratorObject<A, undefined, unknown> => {
			const source = iterable[Symbol.asyncIterator]()
			const done = (): Promise<IteratorResult<A, undefined>> =>
				source.return
					? source.return().then(() => ({ done: true, value: undefined }))
					: Promise.resolve({ done: true, value: undefined })
			return {
				next: () =>
					source.next().then(
						(result) => (result.done ? { done: true, value: undefined } : result),
						(cause: unknown) => {
							throw new ORPCError('SERVICE_UNAVAILABLE', { cause })
						},
					),
				return: done,
				throw: async (error: unknown) => {
					await done()
					throw error
				},
				[Symbol.asyncIterator]() {
					return this
				},
				[Symbol.asyncDispose]: async () => {
					await done()
				},
			}
		}),
	)
