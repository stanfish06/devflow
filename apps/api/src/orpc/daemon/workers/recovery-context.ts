import { ORPCError } from '@orpc/server'

import { workerRecoveryPrompt } from '../../../devflow/worker-journal'
import { authorizedParent } from '../../../devflow/worker-orchestration'
import { checkWorkerRun } from '../../../devflow/worker-run'
import { daemonBase } from '../../base'

// Only the daemon assigned this primary session may rebuild its missing native transcript.
export const workerRecoveryContextProcedure = daemonBase.workers.recoveryContext.handler(({ context, input }) =>
	context.services.db.transaction(async (tx) => {
		const { task, session } = await authorizedParent(tx, context.auth, input.sessionId)
		if (task.worker_session_id !== session.id || task.worker_state !== 'running') throw new ORPCError('NOT_FOUND')
		checkWorkerRun(session.worker_run_id, context.headers)
		const history = await workerRecoveryPrompt(tx, task.id, session.id)
		// The dispatcher preserves all messages in their original order, including author attribution.
		return { prompt: history.prompt + (session.prompt ? '\nLatest user instruction:\n' + session.prompt : '') }
	}),
)
