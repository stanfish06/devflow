import {
	WorkerResponseSchema,
	type WorkerAction,
	type WorkerResponse,
} from '@devflow/api-contract/daemon/workers/orchestrate'
import { taskWorkspaceSessionDirectory } from '@devflow/api-contract/lib/task-workspace-path'
import { conversationEvents } from '@devflow/db/tables/conversation-events'
import { projects } from '@devflow/db/tables/projects'
import { queuedMessages } from '@devflow/db/tables/queued-messages'
import { sessions, type Session } from '@devflow/db/tables/sessions'
import { taskLaunches } from '@devflow/db/tables/task-launches'
import { taskOrganizationAcl } from '@devflow/db/tables/task-organization-acl'
import { taskUserSettings } from '@devflow/db/tables/task-user-settings'
import { tasks, type Task } from '@devflow/db/tables/tasks'
import { workerOrchestrationCommands as commands } from '@devflow/db/tables/worker-orchestration-commands'
import { workspaces, workspaceSelectSchema, type Workspace } from '@devflow/db/tables/workspaces'
import { ORPCError } from '@orpc/server'
import { and, desc, eq, gt, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { hash } from 'ohash'
import { uuidv7 } from 'uuidv7'

import { createSessionForLaunch } from '../db/create-session-for-launch'
import { getTxId } from '../db/get-tx-id'
import { isSessionActive } from '../db/session-statuses'
import { projectReadableByActor } from '../effects/project-workspace/project-authorization'
import { ensureWorkspacePlacementWithExecutor } from '../effects/project-workspace/workspace-placement'
import { makeEffectPostgresDbService, type PostgresDbClient } from '../effects/services/postgres/postgres-db.service'
import { workerRuntime } from './worker-journal'
import { checkWorkerRun } from './worker-run'
import {
	compactScriptValues,
	deliverWorkerScript,
	inspectOrchestratedScripts,
	pendingScript,
} from './worker-script-outbox'
import { resumeWorkerScript, syncWorkerScriptMode } from './worker-scripts'

type Actor = { userId: string; organizationId: string; hostId: string }
type Parent = { session: Session; task: Task; workspace: Workspace }
const scriptResponse = WorkerResponseSchema.shape.scripts.unwrap()

function conflict(message: string) {
	return new ORPCError('CONFLICT', { message })
}

export async function authorizedParent(db: PostgresDbClient, actor: Actor, sessionId: string): Promise<Parent> {
	const [parent] = await db
		.select({ session: sessions, task: tasks, workspace: workspaces })
		.from(sessions)
		.innerJoin(tasks, eq(tasks.id, sessions.task_id))
		.innerJoin(workspaces, and(eq(workspaces.id, tasks.workspace_id), eq(workspaces.project_id, tasks.project_id)))
		.innerJoin(projects, eq(projects.id, tasks.project_id))
		.where(
			and(
				eq(sessions.id, sessionId),
				eq(sessions.host_id, actor.hostId),
				eq(sessions.created_by, actor.userId),
				eq(sessions.organization_id, actor.organizationId),
				eq(sessions.resource_owner_user_id, actor.userId),
				eq(tasks.organization_id, actor.organizationId),
				eq(tasks.resource_owner_user_id, actor.userId),
				eq(workspaces.organization_id, actor.organizationId),
				eq(workspaces.resource_owner_user_id, actor.userId),
				projectReadableByActor(actor),
				eq(projects.archived, false),
				eq(workspaces.archived, false),
				eq(tasks.archived, false),
				eq(tasks.is_draft, false),
				eq(sessions.archived, false),
			),
		)
		.for('no key update', { of: tasks })
	if (!parent || (parent.task.worker_state && parent.task.worker_session_id !== sessionId))
		throw new ORPCError('NOT_FOUND')
	// Board controls take the task lock before the session lock. Recheck session data under its lock.
	const [session] = await db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.id, sessionId),
				eq(sessions.task_id, parent.task.id),
				eq(sessions.organization_id, actor.organizationId),
				eq(sessions.resource_owner_user_id, actor.userId),
				eq(sessions.created_by, actor.userId),
				eq(sessions.host_id, actor.hostId),
				eq(sessions.archived, false),
			),
		)
		.for('no key update')
	if (!session) throw new ORPCError('NOT_FOUND')
	return { ...parent, session }
}

async function child(db: PostgresDbClient, parent: Parent, workerId: string) {
	const [row] = await db
		.select({ task: tasks, session: sessions })
		.from(commands)
		.innerJoin(tasks, eq(tasks.id, commands.worker_id))
		.innerJoin(
			workspaces,
			and(
				eq(workspaces.id, tasks.workspace_id),
				eq(workspaces.project_id, tasks.project_id),
				eq(workspaces.organization_id, tasks.organization_id),
				eq(workspaces.resource_owner_user_id, tasks.resource_owner_user_id),
				eq(workspaces.archived, false),
			),
		)
		.innerJoin(sessions, eq(sessions.id, tasks.worker_session_id))
		.where(
			and(
				eq(commands.parent_task_id, parent.task.id),
				eq(commands.operation, 'spawn'),
				eq(commands.worker_id, workerId),
				eq(tasks.project_id, parent.workspace.project_id),
				eq(tasks.organization_id, parent.task.organization_id),
				eq(tasks.resource_owner_user_id, parent.task.resource_owner_user_id),
				eq(tasks.archived, false),
				eq(sessions.task_id, tasks.id),
				eq(sessions.organization_id, parent.task.organization_id),
				eq(sessions.resource_owner_user_id, parent.task.resource_owner_user_id),
				eq(sessions.host_id, parent.session.host_id),
				eq(sessions.created_by, parent.session.created_by),
				eq(sessions.archived, false),
			),
		)
		.for('no key update', { of: tasks })
	if (!row || !row.task.worker_state) throw new ORPCError('NOT_FOUND')
	const [session] = await db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.id, row.session.id),
				eq(sessions.task_id, workerId),
				eq(sessions.organization_id, parent.task.organization_id),
				eq(sessions.resource_owner_user_id, parent.task.resource_owner_user_id),
				eq(sessions.host_id, parent.session.host_id),
				eq(sessions.created_by, parent.session.created_by),
				eq(sessions.archived, false),
			),
		)
		.for('no key update')
	if (!session) throw new ORPCError('NOT_FOUND')
	return { task: row.task, session }
}

async function spawnChild(db: PostgresDbClient, actor: Actor, parent: Parent, prompt: string) {
	const workerId = uuidv7()
	const sessionId = uuidv7()
	const slug = 'worker-' + workerId
	const title = (prompt.split('\n', 1)[0] ?? prompt).slice(0, 64)
	const repositories = workspaceSelectSchema
		.parse(parent.workspace)
		.repositories.map((repository) => ({ ...repository, branch: slug }))
	await db.insert(workspaces).values({
		id: workerId,
		organization_id: actor.organizationId,
		project_id: parent.workspace.project_id,
		name: title,
		created_by: actor.userId,
		resource_owner_user_id: actor.userId,
		repositories,
	})
	const location = await Effect.runPromise(
		ensureWorkspacePlacementWithExecutor(makeEffectPostgresDbService(db), {
			...actor,
			workspace: { id: workerId, projectId: parent.workspace.project_id, repositories },
			pathSegment: slug,
		}).pipe(
			Effect.catchTag('RepositorySourcesRequired', () =>
				Effect.fail(conflict('The parent host is missing a repository source for this worker.')),
			),
		),
	)
	const workingDirectory = taskWorkspaceSessionDirectory(location.filePath, repositories)
	await db.insert(tasks).values({
		id: workerId,
		organization_id: actor.organizationId,
		resource_owner_user_id: actor.userId,
		created_by: actor.userId,
		project_id: parent.workspace.project_id,
		workspace_id: workerId,
		team_id: parent.task.team_id,
		name: title,
		slug,
		default_working_directory: workingDirectory,
		sandbox: parent.task.sandbox,
		vm_cpus: parent.task.vm_cpus,
		vm_memory_gib: parent.task.vm_memory_gib,
		workflow_type: 'oneshot',
		worktree_timing: 'now',
		worker_state: 'running',
		worker_session_id: sessionId,
	})
	// Keep the parent's organization visibility and task-scoped GitHub choice, including host-login selections.
	const [acl] = await db
		.select()
		.from(taskOrganizationAcl)
		.where(
			and(
				eq(taskOrganizationAcl.task_id, parent.task.id),
				eq(taskOrganizationAcl.organization_id, actor.organizationId),
			),
		)
	if (acl)
		await db.insert(taskOrganizationAcl).values({
			task_id: workerId,
			organization_id: actor.organizationId,
			resource_owner_user_id: actor.userId,
			permission_level: acl.permission_level,
			granted_by: actor.userId,
		})
	const [settings] = await db
		.select()
		.from(taskUserSettings)
		.where(
			and(
				eq(taskUserSettings.task_id, parent.task.id),
				eq(taskUserSettings.organization_id, actor.organizationId),
				eq(taskUserSettings.user_id, actor.userId),
			),
		)
	if (settings?.github_account_id || settings?.github_use_host_login)
		await db.insert(taskUserSettings).values({
			task_id: workerId,
			organization_id: actor.organizationId,
			user_id: actor.userId,
			github_account_id: settings.github_account_id,
			github_use_host_login: settings.github_use_host_login,
		})
	await createSessionForLaunch(db, {
		id: sessionId,
		taskId: workerId,
		organizationId: actor.organizationId,
		resourceOwnerUserId: actor.userId,
		createdBy: actor.userId,
		title,
		prompt,
		workingDirectory,
		hostId: actor.hostId,
		codingAgent: parent.session.coding_agent,
		provider: parent.session.provider,
		model: parent.session.model,
		effort: parent.session.effort ?? undefined,
		fastMode: parent.session.fast_mode ?? undefined,
		permissionsMode: parent.session.permissions_mode,
	})
	await db
		.insert(taskLaunches)
		.values({ task_id: workerId, first_session_id: sessionId, launch_transaction_id: await getTxId(db) })
	return { workerId, sessionId }
}

async function sendPrompt(db: PostgresDbClient, session: Session, task: Task, prompt: string) {
	const eventId = uuidv7()
	if (session.status === 'ready_for_input') {
		await db.insert(conversationEvents).values({
			id: eventId,
			session_id: session.id,
			task_id: session.task_id,
			organization_id: task.organization_id,
			resource_owner_user_id: session.resource_owner_user_id,
			event_type: 'message',
			role: 'user',
			user_id: session.created_by,
			content: prompt,
		})
		await db
			.update(sessions)
			.set({
				status: 'resuming',
				prompt,
				error_message: null,
				error_reason: null,
				num_events: sql`${sessions.num_events} + 1`,
				last_activity_at: BigInt(Date.now()),
			})
			.where(eq(sessions.id, session.id))
		return { id: eventId, delivery: 'resuming' as const }
	}
	if (
		!isSessionActive(session.status) &&
		session.status !== 'ready_for_launch' &&
		session.status !== 'waiting_for_workspace'
	)
		throw conflict('The child agent must be running or ready for input to receive a prompt.')
	await db.insert(queuedMessages).values({
		id: eventId,
		session_id: session.id,
		task_id: session.task_id,
		organization_id: task.organization_id,
		resource_owner_user_id: session.resource_owner_user_id,
		user_id: session.created_by,
		content: prompt,
	})
	return { id: eventId, delivery: 'queued' as const }
}

export async function orchestrateWorker(
	db: PostgresDbClient,
	actor: Actor,
	sessionId: string,
	action: WorkerAction,
	headers?: Parameters<typeof checkWorkerRun>[1],
): Promise<WorkerResponse> {
	const result: WorkerResponse = await db.transaction(async (tx) => {
		const parent = await authorizedParent(tx, actor, sessionId)
		if (action.kind === 'list') {
			const rows = await tx
				.select({
					workerId: tasks.id,
					sessionId: sessions.id,
					name: tasks.name,
					workerState: tasks.worker_state,
					agentStatus: sessions.status,
				})
				.from(commands)
				.innerJoin(tasks, eq(tasks.id, commands.worker_id))
				.innerJoin(
					workspaces,
					and(
						eq(workspaces.id, tasks.workspace_id),
						eq(workspaces.project_id, tasks.project_id),
						eq(workspaces.organization_id, tasks.organization_id),
						eq(workspaces.resource_owner_user_id, tasks.resource_owner_user_id),
						eq(workspaces.archived, false),
					),
				)
				.innerJoin(sessions, eq(sessions.id, tasks.worker_session_id))
				.where(
					and(
						eq(commands.parent_task_id, parent.task.id),
						eq(commands.operation, 'spawn'),
						eq(tasks.project_id, parent.workspace.project_id),
						eq(tasks.resource_owner_user_id, actor.userId),
						eq(tasks.organization_id, actor.organizationId),
						eq(tasks.archived, false),
						eq(sessions.task_id, tasks.id),
						eq(sessions.organization_id, actor.organizationId),
						eq(sessions.resource_owner_user_id, actor.userId),
						eq(sessions.host_id, actor.hostId),
						eq(sessions.created_by, actor.userId),
						eq(sessions.archived, false),
						action.after ? gt(tasks.id, action.after) : undefined,
					),
				)
				.orderBy(tasks.id)
				.limit(51)
			const page = rows.slice(0, 50)
			return {
				workerId: parent.task.id,
				workers: page.map((r) => ({ ...r, workerState: r.workerState ?? 'inactive' })),
				next: rows.length > 50 ? page.at(-1)?.workerId : null,
			}
		}
		const requestedWorkerId = 'workerId' in action ? action.workerId : undefined
		const workerId = requestedWorkerId?.toLowerCase() ?? parent.task.id
		const target = workerId === parent.task.id ? parent : await child(tx, parent, workerId)
		if (action.kind === 'status') {
			const scripts = await inspectOrchestratedScripts(tx, workerId, action)
			const [reply] = action.jobId
				? []
				: await tx
						.select({ text: sql<string>`left(${conversationEvents.content}, 16000)` })
						.from(conversationEvents)
						.where(
							and(
								eq(conversationEvents.session_id, target.session.id),
								eq(conversationEvents.event_type, 'message'),
								eq(conversationEvents.role, 'assistant'),
							),
						)
						.orderBy(desc(conversationEvents.created_at), desc(conversationEvents.id))
						.limit(1)
			return {
				workerId,
				sessionId: target.session.id,
				workerState: target.task.worker_state,
				agentStatus: target.session.status,
				lastReply: reply?.text ?? null,
				scripts: scriptResponse.parse(scripts),
			}
		}
		const requestHash = (targetId: string) => {
			if (action.kind === 'run_script')
				return hash({
					...action,
					workerId: targetId,
					input: action.input ?? null,
					onInterrupt: action.onInterrupt ?? 'pause',
				})
			return hash(action.kind === 'prompt' ? { ...action, workerId: targetId } : action)
		}
		const digest = requestHash(workerId)
		const [existing] = !('key' in action)
			? []
			: await tx
					.select()
					.from(commands)
					.where(and(eq(commands.parent_task_id, parent.task.id), eq(commands.request_key, action.key)))
		if (existing) {
			if (existing.request_hash !== digest) {
				if (
					existing.request_hash !== hash(action) &&
					!(requestedWorkerId && existing.request_hash === requestHash(requestedWorkerId))
				)
					throw conflict('This key was used with different arguments.')
				// Upgrade an exact retry of a pre-canonicalization receipt under the parent lock.
				await tx
					.update(commands)
					.set({ request_hash: digest })
					.where(
						and(
							eq(commands.parent_task_id, parent.task.id),
							eq(commands.request_key, existing.request_key),
						),
					)
			}
			if (action.kind === 'run_script') return { workerId: existing.worker_id, jobId: existing.result_id }
			if (action.kind === 'spawn') {
				// A deleted child leaves its receipt in place so a retry cannot recreate its assignment.
				await child(tx, parent, existing.worker_id)
				return { workerId: existing.worker_id, sessionId: existing.result_id }
			}
			return {
				workerId,
				sessionId: target.session.id,
				delivery: existing.operation === 'prompt_queued' ? 'queued' : 'resuming',
			}
		}
		if (parent.task.worker_session_id === parent.session.id) checkWorkerRun(parent.session.worker_run_id, headers)
		for (const task of [parent.task, target.task]) {
			if (task.worker_state && task.worker_state !== 'running')
				throw conflict('The worker must be running to accept this request.')
		}
		if (!['running', 'launching', 'resuming'].includes(parent.session.status))
			throw conflict('The parent session is no longer executing.')
		if (action.kind === 'resume_script') {
			if ((await syncWorkerScriptMode(tx, workerRuntime(), workerId)) !== 'running')
				throw conflict('The worker must be running to resume a script.')
			return {
				workerId,
				jobId: action.jobId,
				scripts: scriptResponse.parse(
					compactScriptValues(await resumeWorkerScript(workerId, action.jobId), ['state', 'result']),
				),
			}
		}
		let result: WorkerResponse
		let resultId: string
		let operation: typeof commands.$inferInsert.operation
		let submission: typeof commands.$inferInsert.pending_script
		if (action.kind === 'spawn') {
			const spawned = await spawnChild(tx, actor, parent, action.prompt)
			result = spawned
			resultId = spawned.sessionId
			operation = 'spawn'
		} else if (action.kind === 'prompt') {
			if (workerId === parent.task.id) throw conflict('Prompt a child worker spawned by this task.')
			const sent = await sendPrompt(tx, target.session, target.task, action.prompt)
			result = { workerId, sessionId: target.session.id, delivery: sent.delivery }
			resultId = sent.id
			operation = sent.delivery === 'queued' ? 'prompt_queued' : 'prompt_resuming'
		} else {
			resultId = uuidv7()
			submission = pendingScript(
				{
					organizationId: actor.organizationId,
					ownerUserId: actor.userId,
					projectId: parent.workspace.project_id,
				},
				action,
			)
			result = { workerId, jobId: resultId }
			operation = 'run_script'
		}
		await tx.insert(commands).values({
			parent_task_id: parent.task.id,
			request_key: action.key,
			request_hash: digest,
			operation,
			worker_id: result.workerId,
			result_id: resultId,
			pending_script: submission,
			script_due_at: submission ? new Date() : null,
		})
		return result
	})
	if (action.kind === 'run_script' && result.jobId) {
		const job = await deliverWorkerScript(db, result.workerId, result.jobId)
		if (!job) throw new ORPCError('NOT_FOUND')
		// Outbox acknowledgements survive access changes. Recheck the caller before disclosing SQLite data.
		return db.transaction(async (tx) => {
			const parent = await authorizedParent(tx, actor, sessionId)
			if (result.workerId !== parent.task.id) await child(tx, parent, result.workerId)
			return { ...result, scripts: scriptResponse.parse(compactScriptValues(job, ['state', 'result'])) }
		})
	}
	return result
}
