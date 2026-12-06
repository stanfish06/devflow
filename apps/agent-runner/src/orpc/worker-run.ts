import { AsyncLocalStorage } from 'node:async_hooks'

import { Context, Effect } from 'effect'

// An event from an old process must use the generation captured when that run was launched.
export const workerRunContext = new AsyncLocalStorage<string>()

// The SDK and Electric can resume a fiber from callbacks belonging to a different async context.
export const WorkerRunId = Context.Reference<string | undefined>('devflow/WorkerRunId', {
	defaultValue: () => undefined,
})

export function workerRunRequest<A, E>(options: {
	try: (signal: AbortSignal) => Promise<A>
	catch: (cause: unknown) => E
}) {
	return Effect.flatMap(WorkerRunId, (generation) =>
		Effect.tryPromise({
			try: (signal) =>
				generation ? workerRunContext.run(generation, () => options.try(signal)) : options.try(signal),
			catch: options.catch,
		}),
	)
}
