import { projects } from '@devflow/db/tables/projects'
import { sessions } from '@devflow/db/tables/sessions'
import { tasks } from '@devflow/db/tables/tasks'
import { workspaces } from '@devflow/db/tables/workspaces'
import { ORPCError } from '@orpc/server'
import { and, eq } from 'drizzle-orm'

import { projectReadableByActor } from '../effects/project-workspace/project-authorization'
import type { PostgresDbClient } from '../effects/services/postgres/postgres-db.service'
import { workerRuntime } from './worker-journal'
import { executeWorkerScript } from './worker-script-executor'
import { WorkerRuntimeHttpError, type ScriptSubmission, type startWorkerRuntime } from './worker-supervisor-runtime'

type Runtime = Awaited<ReturnType<typeof startWorkerRuntime>>

export async function workerProjectAvailable(
	db: PostgresDbClient,
	task: Pick<typeof tasks.$inferSelect, 'project_id' | 'workspace_id' | 'organization_id' | 'resource_owner_user_id'>,
) {
	if (!task.project_id || !task.workspace_id) return false
	const [scope] = await db
		.select({ id: projects.id })
		.from(projects)
		.innerJoin(workspaces, eq(workspaces.project_id, projects.id))
		.where(
			and(
				eq(projects.id, task.project_id),
				eq(workspaces.id, task.workspace_id),
				projectReadableByActor({ organizationId: task.organization_id, userId: task.resource_owner_user_id }),
				eq(workspaces.organization_id, task.organization_id),
				eq(workspaces.resource_owner_user_id, task.resource_owner_user_id),
				eq(projects.archived, false),
				eq(workspaces.archived, false),
			),
		)
		.for('share')
	return !!scope
}

export function submitWorkerScript(workerId: string, submission: ScriptSubmission) {
	return workerRuntime().submitScript(workerId, submission)
}

export async function resumeWorkerScript(workerId: string, jobId: string) {
	try {
		return await workerRuntime().resumeScript(workerId, jobId)
	} catch (error) {
		if (error instanceof WorkerRuntimeHttpError) {
			if (error.status === 404) throw new ORPCError('NOT_FOUND', { message: 'Unknown worker script' })
			if (error.status === 409)
				throw new ORPCError('CONFLICT', { message: 'The worker or script cannot resume in its current state.' })
		}
		throw error
	}
}

export async function inspectWorkerScripts(
	workerId: string,
	options: { jobId?: string; after?: number; afterJobId?: string; limit?: number },
) {
	const runtime = workerRuntime()
	if (!options.jobId) return { jobs: await runtime.listScripts(workerId, options.afterJobId) }
	const job = await runtime.readScript(workerId, options.jobId)
	if (!job) throw new ORPCError('NOT_FOUND', { message: 'Unknown worker script' })
	const checkpoints =
		options.after === undefined
			? []
			: await runtime.scriptCheckpoints(workerId, job.jobId, options.after, options.limit)
	// Treat the first read as the snapshot boundary while checkpoints continue to arrive.
	return { job, checkpoints: checkpoints.filter((entry) => entry.version <= job.version) }
}

export async function syncWorkerScriptMode(db: PostgresDbClient, runtime: Runtime, workerId: string) {
	// Serialize mode reconciliation with board controls so a stale poll cannot undo a pause.
	return db.transaction(async (tx) => {
		const [task] = await tx
			.select({
				state: tasks.worker_state,
				archived: tasks.archived,
				project_id: tasks.project_id,
				workspace_id: tasks.workspace_id,
				organization_id: tasks.organization_id,
				resource_owner_user_id: tasks.resource_owner_user_id,
				sessionArchived: sessions.archived,
			})
			.from(tasks)
			.leftJoin(sessions, eq(sessions.id, tasks.worker_session_id))
			.where(eq(tasks.id, workerId))
			.for('share', { of: tasks })
		let mode: 'paused' | 'running' | 'killed' = 'running'
		if (!task || task.state === 'killed') mode = 'killed'
		else if (
			task.archived ||
			!(await workerProjectAvailable(tx, task)) ||
			task.sessionArchived ||
			task.state === 'paused' ||
			task.state === 'draft'
		)
			mode = 'paused'
		await runtime.setScriptMode(workerId, mode)
		return mode
	})
}

// Reserve capacity before the asynchronous claim. Additional jobs stay in SQLite until the next alarm.
export function createScriptDispatcher(db: PostgresDbClient) {
	const active = new Set<Promise<void>>()
	const stopping = new AbortController()
	const pendingClaims = new Set<string>()
	function dispatch(workerId: string, runtime: Runtime) {
		if (stopping.signal.aborted || active.size >= 4 || pendingClaims.has(workerId)) return
		pendingClaims.add(workerId)
		const execution = (async () => {
			const isRunnable = async () => (await syncWorkerScriptMode(db, runtime, workerId)) === 'running'
			const claim = await (async () => {
				try {
					return (await isRunnable()) ? await runtime.claimScript(workerId) : null
				} finally {
					pendingClaims.delete(workerId)
				}
			})()
			if (claim)
				await executeWorkerScript(runtime, workerId, claim, stopping.signal, undefined, undefined, isRunnable)
		})().catch((error) => {
			if (!stopping.signal.aborted) console.error('Worker script attempt stopped', workerId, error)
		})
		active.add(execution)
		void execution.finally(() => active.delete(execution))
	}
	return {
		dispatch,
		async stop() {
			stopping.abort()
			await Promise.allSettled(active)
		},
	}
}
