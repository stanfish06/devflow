import {
	WorkerActionSchema,
	WorkerListSchema,
	WorkerPromptSchema,
	WorkerResumeScriptSchema,
	WorkerRunScriptSchema,
	WorkerSpawnSchema,
	WorkerStatusSchema,
	type WorkerAction,
	type WorkerResponse,
} from '@devflow/api-contract/daemon/workers/orchestrate'
import type { Session } from '@devflow/db/tables/sessions'
import type { Task } from '@devflow/db/tables/tasks'

export const SPAWN_WORKER_TOOL_NAME = 'spawn_worker'

export function canOrchestrateWorkers(
	task: Pick<Task, 'project_id' | 'worker_state' | 'worker_session_id'> | undefined,
	session: Pick<Session, 'id' | 'worker_run_id'>,
) {
	if (!task) return false
	if ((task.worker_state || task.worker_session_id) && task.worker_session_id !== session.id) return false
	// The API can publish the session's run ID before the task's worker metadata reaches the host.
	return Boolean(task.project_id || session.worker_run_id)
}

/** Bind the authenticated session in the adapter, outside the tools' argument schemas. */
export type DispatchWorkerAction = (action: WorkerAction) => Promise<WorkerResponse>

export const WORKER_TOOLS = [
	{
		name: SPAWN_WORKER_TOOL_NAME,
		kind: 'spawn',
		description:
			'Start a child agent on its own board card in this project. Supply its assignment and a stable key for this dispatch. Reuse the key on retries to return the same worker.',
		input: WorkerSpawnSchema.omit({ kind: true }).strict(),
	},
	{
		name: 'prompt_worker',
		kind: 'prompt',
		description:
			'Send the next assignment to a child worker by workerId. Supply a new key for each distinct instruction and reuse it when retrying that instruction.',
		input: WorkerPromptSchema.omit({ kind: true }).strict(),
	},
	{
		name: 'list_workers',
		kind: 'list',
		description:
			'List the child board workers owned by this task and their IDs. Pass the returned next cursor as after for the following page.',
		input: WorkerListSchema.omit({ kind: true }).strict(),
	},
	{
		name: 'run_worker_script',
		kind: 'run_script',
		description:
			'Start a durable JavaScript job on this task, or on its child identified by workerId. Give it a stable key and export default async function(job) from source. job.input is the submitted JSON input. job.checkpoint is the latest committed JSON state, initially null, and job.version is the committed step count. The job runs in an isolated workerd without filesystem or network access. Use await job.commit(state, result?) to save a step and its optional output together. Return a JSON value to finish. On restart the function runs from the beginning: use job.checkpoint to choose the next step. The default onInterrupt is pause; choose retry for automatic retry. Inspect an interrupted job for its saved progress before resuming it.',
		input: WorkerRunScriptSchema.omit({ kind: true }).strict(),
	},
	{
		name: 'inspect_worker',
		kind: 'status',
		description:
			'Read a worker and its durable jobs. Omit workerId for this task. Omit jobId to discover jobs and pass scripts.nextAfterJobId as afterJobId for more. Pass jobId to read the latest checkpoint before resuming. For step history start at after=0, then pass scripts.nextAfter as after. Retrieve omitted JSON via slice {field, version?, offset?}. Concatenate scripts.slice.text pages using nextOffset. Set version for state/output, omit for result.',
		input: WorkerStatusSchema.omit({ kind: true }).strict(),
	},
	{
		name: 'resume_worker_script',
		kind: 'resume_script',
		description:
			'Resume the same interrupted script job by the jobId you inspected. Supply workerId when the script belongs to a child. The stored source and input run again from the last committed checkpoint.',
		input: WorkerResumeScriptSchema.omit({ kind: true }).strict(),
	},
] as const

export type WorkerTool = (typeof WORKER_TOOLS)[number]

export async function callWorkerTool(spec: WorkerTool, args: unknown, dispatch: DispatchWorkerAction) {
	try {
		const input = spec.input.parse(args)
		const action = WorkerActionSchema.parse({ ...input, kind: spec.kind })
		return { success: true, text: JSON.stringify(await dispatch(action)) }
	} catch (error) {
		return { success: false, text: error instanceof Error ? error.message : String(error) }
	}
}
