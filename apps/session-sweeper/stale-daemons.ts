import { approvals } from '@devflow/db/tables/approvals'
import { onlineHosts } from '@devflow/db/tables/online-hosts'
import { projects } from '@devflow/db/tables/projects'
import { DAEMON_ACTIVE_SESSION_STATUSES, sessions } from '@devflow/db/tables/sessions'
import { tasks } from '@devflow/db/tables/tasks'
import { workspaces } from '@devflow/db/tables/workspaces'
import { and, asc, eq, exists, inArray, lt, notExists, or } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

export const STALE_DAEMON_AFTER_MS = 120_000
const BATCH_SIZE = 100

export type Database = PostgresJsDatabase<Record<string, never>>

export type StaleDaemonBatchResult = {
	registrationsMarkedOffline: number
	sessionsFailed: number
	approvalsRejected: number
}

export type StaleDaemonReconciliationResult = StaleDaemonBatchResult & {
	batchesCompleted: number
}

const emptyBatchResult = (): StaleDaemonBatchResult => ({
	registrationsMarkedOffline: 0,
	sessionsFailed: 0,
	approvalsRejected: 0,
})

function registrationCondition(registration: { hostId: string; organizationId: string; userId: string }) {
	return and(
		eq(onlineHosts.host_id, registration.hostId),
		eq(onlineHosts.organization_id, registration.organizationId),
		eq(onlineHosts.user_id, registration.userId),
	)
}

function sessionRegistrationCondition(registration: { hostId: string; organizationId: string; userId: string }) {
	return and(
		eq(sessions.host_id, registration.hostId),
		eq(sessions.organization_id, registration.organizationId),
		eq(sessions.created_by, registration.userId),
	)
}

export async function sweepStaleDaemonBatch(db: Database, cutoff: bigint): Promise<StaleDaemonBatchResult> {
	return db.transaction(async (tx) => {
		const candidates = await tx
			.select({
				hostId: onlineHosts.host_id,
				organizationId: onlineHosts.organization_id,
				userId: onlineHosts.user_id,
			})
			.from(onlineHosts)
			.where(and(eq(onlineHosts.status, 'online'), lt(onlineHosts.last_seen, cutoff)))
			.orderBy(
				asc(onlineHosts.last_seen),
				asc(onlineHosts.host_id),
				asc(onlineHosts.organization_id),
				asc(onlineHosts.user_id),
			)
			.limit(BATCH_SIZE)
			.for('update', { skipLocked: true })

		if (candidates.length === 0) {
			return emptyBatchResult()
		}

		const candidateFilter = or(...candidates.map(registrationCondition))
		if (!candidateFilter) {
			return emptyBatchResult()
		}

		const transitioned = await tx
			.update(onlineHosts)
			.set({ status: 'offline' })
			.where(and(candidateFilter, eq(onlineHosts.status, 'online'), lt(onlineHosts.last_seen, cutoff)))
			.returning({
				hostId: onlineHosts.host_id,
				organizationId: onlineHosts.organization_id,
				userId: onlineHosts.user_id,
			})

		if (transitioned.length === 0) {
			return emptyBatchResult()
		}

		const sessionFilter = or(...transitioned.map(sessionRegistrationCondition))
		if (!sessionFilter) {
			return { ...emptyBatchResult(), registrationsMarkedOffline: transitioned.length }
		}

		const now = BigInt(Date.now())
		// A worker can reopen a lost conversation when its host returns. Approval and usage waits need operator input.
		await tx
			.update(sessions)
			.set({
				status: 'lost',
				error_message: 'Worker host timed out. Waiting for it to reconnect.',
				updated_at: now,
			})
			.where(
				and(
					sessionFilter,
					inArray(sessions.status, ['launching', 'running', 'resuming']),
					exists(
						tx
							.select({ id: tasks.id })
							.from(tasks)
							.innerJoin(projects, eq(projects.id, tasks.project_id))
							.innerJoin(workspaces, eq(workspaces.id, tasks.workspace_id))
							.where(
								and(
									eq(tasks.id, sessions.task_id),
									eq(tasks.organization_id, sessions.organization_id),
									eq(tasks.worker_state, 'running'),
									eq(tasks.worker_session_id, sessions.id),
									eq(tasks.archived, false),
									eq(projects.archived, false),
									eq(projects.organization_id, tasks.organization_id),
									or(
										eq(projects.private, false),
										eq(projects.resource_owner_user_id, tasks.resource_owner_user_id),
									),
									eq(workspaces.organization_id, tasks.organization_id),
									eq(workspaces.project_id, projects.id),
									eq(workspaces.resource_owner_user_id, tasks.resource_owner_user_id),
									eq(workspaces.archived, false),
								),
							),
					),
					notExists(
						tx
							.select({ id: approvals.id })
							.from(approvals)
							.where(and(eq(approvals.session_id, sessions.id), eq(approvals.status, 'pending'))),
					),
				),
			)
		const failedSessions = await tx
			.update(sessions)
			.set({
				status: 'failed',
				error_message: 'Session failed because the daemon timed out',
				updated_at: now,
			})
			.where(and(sessionFilter, inArray(sessions.status, DAEMON_ACTIVE_SESSION_STATUSES)))
			.returning({ id: sessions.id })

		const interruptedSessions = await tx
			.update(sessions)
			.set({ status: 'interrupted', updated_at: now })
			.where(and(sessionFilter, eq(sessions.status, 'interrupt_requested')))
			.returning({ id: sessions.id })

		let rejectedApprovals: { id: string }[] = []
		const affectedSessionIds = [...failedSessions, ...interruptedSessions].map((session) => session.id)
		if (affectedSessionIds.length > 0) {
			rejectedApprovals = await tx
				.update(approvals)
				.set({ status: 'denied', comment: 'Daemon timed out', responded_at: now })
				.where(and(inArray(approvals.session_id, affectedSessionIds), eq(approvals.status, 'pending')))
				.returning({ id: approvals.id })
		}

		return {
			registrationsMarkedOffline: transitioned.length,
			sessionsFailed: failedSessions.length,
			approvalsRejected: rejectedApprovals.length,
		}
	})
}

export async function reconcileStaleDaemons(
	db: Database,
	cutoff: bigint,
	sweepBatch: (db: Database, cutoff: bigint) => Promise<StaleDaemonBatchResult> = sweepStaleDaemonBatch,
): Promise<StaleDaemonReconciliationResult> {
	const result: StaleDaemonReconciliationResult = {
		...emptyBatchResult(),
		batchesCompleted: 0,
	}

	while (true) {
		const batch = await sweepBatch(db, cutoff)
		if (batch.registrationsMarkedOffline === 0) {
			return result
		}

		result.batchesCompleted += 1
		result.registrationsMarkedOffline += batch.registrationsMarkedOffline
		result.sessionsFailed += batch.sessionsFailed
		result.approvalsRejected += batch.approvalsRejected
	}
}
