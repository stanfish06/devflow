import { WorkerRunScriptSchema } from '@devflow/api-contract/daemon/workers/orchestrate'
import { projects } from '@devflow/db/tables/projects'
import { tasks } from '@devflow/db/tables/tasks'
import { workerOrchestrationCommands as commands } from '@devflow/db/tables/worker-orchestration-commands'
import { workspaces } from '@devflow/db/tables/workspaces'
import { ORPCError } from '@orpc/server'
import { and, eq, gt, isNotNull, lte, or, sql } from 'drizzle-orm'

import { projectReadableByActor } from '../effects/project-workspace/project-authorization'
import type { PostgresDbClient } from '../effects/services/postgres/postgres-db.service'
import { inspectWorkerScripts, submitWorkerScript } from './worker-scripts'

type Receipt = typeof commands.$inferSelect
type PendingScript = NonNullable<Receipt['pending_script']>
const definition = WorkerRunScriptSchema.pick({ source: true, input: true, onInterrupt: true })

export function pendingScript(
	scope: Omit<PendingScript, 'definitionJson'>,
	action: typeof WorkerRunScriptSchema._output,
): PendingScript {
	const input = action.input ?? null
	if (!action.source.trim() || Buffer.byteLength(JSON.stringify(input)) > 128 * 1024)
		throw new ORPCError('BAD_REQUEST', {
			message: 'A worker script requires nonblank source and a JSON input of at most 128 KiB.',
		})
	// Encode the definition as a string so JSON null characters survive PostgreSQL jsonb.
	return {
		...scope,
		definitionJson: JSON.stringify({ source: action.source, input, onInterrupt: action.onInterrupt ?? 'pause' }),
	}
}

function scriptReceipt(workerId: string, jobId?: string) {
	return and(
		eq(commands.worker_id, workerId),
		eq(commands.operation, 'run_script'),
		jobId ? eq(commands.result_id, jobId) : undefined,
	)
}

function pendingStatus(jobId: string, error: string | null) {
	return {
		jobId,
		status: error ? 'killed' : 'pending_delivery',
		version: 0,
		attempts: 0,
		state: null,
		result: null,
		error,
	}
}

async function lockDeliveryTask(db: PostgresDbClient, taskId: string, scope: PendingScript) {
	const [task] = await db
		.select({
			state: tasks.worker_state,
			archived: tasks.archived,
			projectArchived: projects.archived,
			workspaceArchived: workspaces.archived,
		})
		.from(tasks)
		.innerJoin(projects, eq(projects.id, tasks.project_id))
		.innerJoin(
			workspaces,
			and(
				eq(workspaces.id, tasks.workspace_id),
				eq(workspaces.project_id, tasks.project_id),
				eq(workspaces.organization_id, tasks.organization_id),
				eq(workspaces.resource_owner_user_id, tasks.resource_owner_user_id),
			),
		)
		.where(
			and(
				eq(tasks.id, taskId),
				eq(tasks.project_id, scope.projectId),
				eq(tasks.resource_owner_user_id, scope.ownerUserId),
				eq(tasks.organization_id, scope.organizationId),
				projectReadableByActor({ organizationId: scope.organizationId, userId: scope.ownerUserId }),
			),
		)
		.for('share', { of: tasks })
	return task
}

/** Commit the authorization and immutable target before attempting the cross-store write. */
export async function deliverWorkerScript(db: PostgresDbClient, workerId: string, jobId: string) {
	return db.transaction(async (tx) => {
		const key = scriptReceipt(workerId, jobId)
		const [initial] = await tx.select().from(commands).where(key)
		if (!initial) throw new ORPCError('NOT_FOUND')
		if (initial.script_delivery_error) return pendingStatus(jobId, initial.script_delivery_error)
		if (!initial.pending_script) return (await inspectWorkerScripts(workerId, { jobId })).job
		// Lock in the same parent-then-child order as task controls and orchestration.
		const parent = await lockDeliveryTask(tx, initial.parent_task_id, initial.pending_script)
		const target =
			initial.parent_task_id === workerId ? parent : await lockDeliveryTask(tx, workerId, initial.pending_script)
		const [receipt] = await tx.select().from(commands).where(key).for('no key update')
		if (!receipt) throw new ORPCError('NOT_FOUND')
		if (receipt.script_delivery_error) return pendingStatus(jobId, receipt.script_delivery_error)
		if (!receipt.pending_script) return (await inspectWorkerScripts(workerId, { jobId })).job
		if (!parent || !target || parent.state === 'killed' || target.state === 'killed') {
			const error = 'The worker or its parent is no longer available.'
			await tx
				.update(commands)
				.set({ pending_script: null, script_due_at: null, script_delivery_error: error })
				.where(key)
			return pendingStatus(jobId, error)
		}
		// Keep paused jobs durable and move deferred entries behind other due submissions.
		const retryAt = new Date(Date.now() + 5_000)
		if (
			[parent, target].some(
				(task) =>
					task.archived ||
					task.projectArchived ||
					task.workspaceArchived ||
					(task.state && task.state !== 'running'),
			)
		) {
			await tx.update(commands).set({ script_due_at: retryAt }).where(key)
			return pendingStatus(jobId, null)
		}
		const saved = definition.parse(JSON.parse(receipt.pending_script.definitionJson))
		let job
		try {
			job = await submitWorkerScript(workerId, {
				jobId,
				source: saved.source,
				input: saved.input ?? null,
				onInterrupt: saved.onInterrupt,
			})
		} catch {
			// A lost acknowledgement leaves the same job ID and definition available to the next scan.
			await tx.update(commands).set({ script_due_at: retryAt }).where(key)
			return pendingStatus(jobId, null)
		}
		await tx.update(commands).set({ pending_script: null, script_due_at: null }).where(key)
		return job
	})
}

export async function flushPendingWorkerScripts(db: PostgresDbClient): Promise<void> {
	const due = await db
		.select({ workerId: commands.worker_id, jobId: commands.result_id })
		.from(commands)
		.where(lte(commands.script_due_at, sql`now()`))
		.orderBy(commands.script_due_at)
		.limit(8)
	// Bound concurrent database locks and local runtime requests when many jobs await delivery.
	for (let i = 0; i < due.length; i += 4) {
		await Promise.all(due.slice(i, i + 4).map(({ workerId, jobId }) => deliverWorkerScript(db, workerId, jobId)))
	}
}

/** Include accepted jobs while their delivery to SQLite is outstanding. */
export async function inspectOrchestratedScripts(
	db: PostgresDbClient,
	workerId: string,
	options: { jobId?: string; after?: number; afterJobId?: string },
) {
	const pending = await db
		.select({ jobId: commands.result_id, error: commands.script_delivery_error })
		.from(commands)
		.where(
			and(
				scriptReceipt(workerId, options.jobId),
				or(isNotNull(commands.pending_script), isNotNull(commands.script_delivery_error)),
				options.afterJobId ? gt(commands.result_id, options.afterJobId) : undefined,
			),
		)
		.orderBy(commands.result_id)
		.limit(50)
	if (options.jobId && pending[0])
		return { job: pendingStatus(pending[0].jobId, pending[0].error), checkpoints: [], nextAfter: null }
	let status
	try {
		status = await inspectWorkerScripts(workerId, options)
	} catch (error) {
		if (options.jobId) throw error
		// PostgreSQL still identifies accepted jobs while SQLite restarts. Mark unknown progress explicitly.
		const receipts = await db
			.select({
				jobId: commands.result_id,
				error: commands.script_delivery_error,
				pending: sql<boolean>`${commands.pending_script} IS NOT NULL`,
			})
			.from(commands)
			.where(
				and(
					scriptReceipt(workerId),
					options.afterJobId ? gt(commands.result_id, options.afterJobId) : undefined,
				),
			)
			.orderBy(commands.result_id)
			.limit(50)
		const jobs = receipts.map((row) =>
			row.pending || row.error
				? pendingStatus(row.jobId, row.error)
				: { jobId: row.jobId, status: 'unavailable' },
		)
		return { jobs, nextAfterJobId: jobs.at(-1)?.jobId ?? null, runtimeUnavailable: true }
	}
	if (status.jobs) {
		const summaries = new Map(
			status.jobs.map(({ jobId, status, version, attempts, onInterrupt }) => [
				jobId,
				{ jobId, status, version, attempts, onInterrupt },
			]),
		)
		const awaiting = pending
			.filter((row) => !summaries.has(row.jobId))
			.map((row) => pendingStatus(row.jobId, row.error))
		const jobs = [...summaries.values(), ...awaiting].sort((a, b) => a.jobId.localeCompare(b.jobId)).slice(0, 50)
		// The runtime can cap a page before 50 based on bytes. Never advance past unseen SQLite rows.
		const lastOnDisk = status.jobs.at(-1)?.jobId
		const page = lastOnDisk ? jobs.filter((job) => job.jobId <= lastOnDisk) : jobs
		return { jobs: page, nextAfterJobId: page.at(-1)?.jobId ?? null }
	}
	const last = status.checkpoints.at(-1)?.version
	return { ...status, nextAfter: last !== undefined && last < status.job.version ? last : null }
}
