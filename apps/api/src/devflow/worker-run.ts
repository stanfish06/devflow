import { ORPCError } from '@orpc/server'

// Before the first requeue, older daemons and existing sessions have no generation to compare.
export function checkWorkerRun(
	workerRunId: string | null,
	headers: Headers | Record<string, string | undefined> | undefined,
) {
	if (!workerRunId) return
	const received =
		headers instanceof Headers ? headers.get('x-devflow-worker-run') : headers?.['x-devflow-worker-run']
	if (received !== workerRunId)
		throw new ORPCError('CONFLICT', { message: 'The worker has moved to a new execution.' })
}
