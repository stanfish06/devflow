import { conversationEvents } from '@devflow/db/tables/conversation-events'
import { sessions, type Session } from '@devflow/db/tables/sessions'
import { tasks } from '@devflow/db/tables/tasks'
import { ORPCError } from '@orpc/server'
import { and, eq, inArray, sql } from 'drizzle-orm'

import { getTxId } from '../db/get-tx-id'
import { validateHostOwnership } from '../db/host-auth'
import { rejectPendingApprovals } from '../db/reject-pending-approvals'
import { isSessionActive } from '../db/session-statuses'
import type { PostgresDbClient } from '../effects/services/postgres/postgres-db.service'
import { syncWorkerJournal, workerRecoveryPrompt, workerResumeInstruction, workerRuntime } from './worker-journal'
import { syncWorkerScriptMode, workerProjectAvailable } from './worker-scripts'

type Actor = { organizationId: string; userId: string }

/** Both the board and the supervisor lock the task before the session. */
async function lockWorker(db: PostgresDbClient, taskId: string, actor?: Actor) {
	const [task] = await db
		.select()
		.from(tasks)
		.where(
			and(
				eq(tasks.id, taskId),
				actor && eq(tasks.archived, false),
				actor && eq(tasks.organization_id, actor.organizationId),
				actor && eq(tasks.resource_owner_user_id, actor.userId),
			),
		)
		.for('no key update')
	if (!task?.worker_state) return
	const [session] = task.worker_session_id
		? await db
				.select()
				.from(sessions)
				.where(
					and(
						eq(sessions.id, task.worker_session_id),
						eq(sessions.task_id, taskId),
						eq(sessions.organization_id, task.organization_id),
						eq(sessions.resource_owner_user_id, task.resource_owner_user_id),
					),
				)
				.for('no key update')
		: []
	return { task, session }
}

/** Called with the session locked. A launch lost before SDK initialization still carries its first prompt. */
async function resumeWorkerSession(
	db: PostgresDbClient,
	session: Session,
	organizationId: string,
	requestedBy: string | null,
	recoveryId?: string,
) {
	if (!session.task_id) throw new Error('The worker session is missing its task')
	const recovery = await workerRecoveryPrompt(db, session.task_id, session.id)
	const lastActivity = BigInt(Date.now())
	if (!session.coding_agent_session_id && !recovery.hasHistory) {
		if (recoveryId)
			await db.insert(conversationEvents).values({
				id: recoveryId,
				session_id: session.id,
				task_id: session.task_id,
				organization_id: organizationId,
				resource_owner_user_id: session.resource_owner_user_id,
				event_type: 'system',
				role: 'system',
				content: 'Relaunched the worker before its agent initialized.',
			})
		await db
			.update(sessions)
			.set({
				status: 'ready_for_launch',
				error_reason: null,
				error_message: null,
				last_activity_at: lastActivity,
				num_events: recoveryId ? sql`${sessions.num_events} + 1` : undefined,
			})
			.where(eq(sessions.id, session.id))
		return
	}
	await db.insert(conversationEvents).values({
		id: recoveryId,
		session_id: session.id,
		task_id: session.task_id,
		organization_id: organizationId,
		resource_owner_user_id: session.resource_owner_user_id,
		event_type: 'message',
		role: 'user',
		user_id: requestedBy,
		content: workerResumeInstruction,
	})
	await db
		.update(sessions)
		.set({
			status: 'resuming',
			error_message: null,
			error_reason: null,
			last_activity_at: lastActivity,
			num_events: sql`${sessions.num_events} + 1`,
		})
		.where(eq(sessions.id, session.id))
	// The status trigger assigned a new generation. Mark just this dispatch for journal recovery.
	await db
		.update(sessions)
		.set({ worker_recovery_run_id: sql`${sessions.worker_run_id}` })
		.where(eq(sessions.id, session.id))
}

export type RecoveryPolicy = 'recover' | 'cooldown' | 'exhausted'

export async function recoverLostWorker(
	db: PostgresDbClient,
	taskId: string,
	policy: RecoveryPolicy,
	recoveryId?: string,
): Promise<'watching' | 'inactive' | 'recovered'> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`)
		const worker = await lockWorker(tx, taskId)
		if (!worker?.session) return 'inactive'
		const { session } = worker
		if (recoveryId) {
			const [receipt] = await tx
				.select({ id: conversationEvents.id })
				.from(conversationEvents)
				.where(and(eq(conversationEvents.id, recoveryId), eq(conversationEvents.session_id, session.id)))
			if (receipt) return 'recovered'
		}
		if (
			worker.task.archived ||
			worker.task.worker_state !== 'running' ||
			session.archived ||
			!(await workerProjectAvailable(tx, worker.task))
		)
			return 'inactive'
		await syncWorkerJournal(tx, taskId, session.id)
		if (session.status === 'lost' && policy !== 'cooldown') {
			if (!(await validateHostOwnership(tx, session.host_id, session.created_by, worker.task.organization_id))) {
				return 'watching'
			}
			if (policy === 'exhausted') {
				await tx
					.update(sessions)
					.set({
						status: 'failed',
						error_message:
							'Automatic recovery stopped after repeated agent losses. Check the host, then resume the worker.',
					})
					.where(eq(sessions.id, session.id))
				return 'inactive'
			}
			await resumeWorkerSession(tx, session, worker.task.organization_id, null, recoveryId)
			return 'recovered'
		}
		if (['failed', 'ready_for_input', 'interrupted', 'draft'].includes(session.status)) return 'inactive'
		return 'watching'
	})
}

export async function controlWorker(
	db: PostgresDbClient,
	actor: Actor,
	taskId: string,
	action: 'pause' | 'resume' | 'kill',
) {
	const result = await db.transaction(async (tx) => {
		const worker = await lockWorker(tx, taskId, actor)
		if (!worker) throw new ORPCError('NOT_FOUND')
		const { task, session } = worker
		const target = { pause: 'paused', resume: 'running', kill: 'killed' } as const
		const retry =
			action === 'resume' &&
			task.worker_state === 'running' &&
			session &&
			['failed', 'interrupted'].includes(session.status)
		if (task.worker_state !== target[action] || retry) {
			if (!session || task.worker_state === 'killed' || task.worker_state === 'draft') {
				throw new ORPCError('BAD_REQUEST', { message: 'This worker cannot perform that action.' })
			}
			if (action === 'resume') {
				if (!(await workerProjectAvailable(tx, task))) throw new ORPCError('NOT_FOUND')
				if (
					session.archived ||
					session.created_by !== task.resource_owner_user_id ||
					!(await validateHostOwnership(tx, session.host_id, session.created_by, task.organization_id))
				) {
					throw new ORPCError('CONFLICT', {
						message: 'This worker requires its active session and its original authorized host.',
					})
				}
				if (isSessionActive(session.status) || session.status === 'interrupt_requested') {
					throw new ORPCError('BAD_REQUEST', { message: 'Wait for the agent to acknowledge its pause.' })
				}
				// A completed turn stays idle. Resume only re-enables its supervisor.
				if (session.status !== 'ready_for_input') {
					await resumeWorkerSession(tx, session, task.organization_id, actor.userId)
				}
			} else {
				await rejectPendingApprovals(tx, {
					organizationId: task.organization_id,
					hostId: session.host_id,
					sessionId: session.id,
					comment: action === 'kill' ? 'Worker killed' : 'Worker paused',
				})
				// An active turn acknowledges the interrupt asynchronously. Remove unclaimed launches from the queue directly.
				let status = session.status
				if (['ready_for_launch', 'waiting_for_workspace', 'resuming'].includes(status)) status = 'interrupted'
				else if (isSessionActive(status)) status = 'interrupt_requested'
				await tx
					.update(sessions)
					.set({ status, last_activity_at: BigInt(Date.now()) })
					.where(eq(sessions.id, session.id))
			}
			await tx.update(tasks).set({ worker_state: target[action] }).where(eq(tasks.id, taskId))
		}
		return { success: true as const, transactionId: await getTxId(tx) }
	})
	try {
		await syncWorkerScriptMode(db, workerRuntime(), taskId)
	} catch (error) {
		// The committed task state is reconciled again before script submission, resume, claim and heartbeat.
		console.warn('Worker mode delivery deferred', taskId, error)
	}
	return result
}

/** With the session locked, a concurrent lifecycle change must wait for the caller to commit. */
export async function workerBlocksSession(db: PostgresDbClient, taskId: string | null, sessionId: string) {
	if (!taskId) return false
	const [worker] = await db
		.select({ id: tasks.id })
		.from(tasks)
		.where(
			and(
				eq(tasks.id, taskId),
				eq(tasks.worker_session_id, sessionId),
				inArray(tasks.worker_state, ['paused', 'killed']),
			),
		)
		.limit(1)
	return !!worker
}
