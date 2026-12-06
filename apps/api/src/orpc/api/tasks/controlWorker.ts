import { controlWorker } from '../../../devflow/worker-control'
import { apiBaseOrgRequired } from '../../base'

export const controlWorkerProcedure = apiBaseOrgRequired.tasks.controlWorker.handler(({ input, context }) =>
	controlWorker(context.services.db, context.auth, input.taskId, input.action),
)
