import { conversationEvents } from '@devflow/db/tables/conversation-events'
import { ORPCError } from '@orpc/server'
import { and, desc, eq, isNull } from 'drizzle-orm'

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
		const [instruction] = await tx
			.select({ content: conversationEvents.content })
			.from(conversationEvents)
			.where(
				and(
					eq(conversationEvents.task_id, task.id),
					eq(conversationEvents.session_id, session.id),
					eq(conversationEvents.event_type, 'message'),
					eq(conversationEvents.role, 'user'),
					isNull(conversationEvents.parent_tool_use_id),
				),
			)
			.orderBy(desc(conversationEvents.created_at), desc(conversationEvents.id))
			.limit(1)
		return {
			prompt: history.prompt + (instruction?.content ? '\nLatest user instruction:\n' + instruction.content : ''),
		}
	}),
)
