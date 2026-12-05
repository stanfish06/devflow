import { orchestrateWorker } from '../../../devflow/worker-orchestration'
import { daemonBase } from '../../base'

export const orchestrateWorkersProcedure = daemonBase.workers.orchestrate.handler(({ context, input }) =>
	orchestrateWorker(context.services.db, context.auth, input.sessionId, input.action, context.headers),
)
