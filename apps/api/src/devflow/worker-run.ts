import type { SessionStatus } from '@devflow/db/tables/sessions'
import { ORPCError } from '@orpc/server'

export function workerRunFinished(runId: string | null, status: SessionStatus) {
	return !!runId && (status === 'ready_for_input' || status === 'interrupted' || status === 'failed')
}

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
