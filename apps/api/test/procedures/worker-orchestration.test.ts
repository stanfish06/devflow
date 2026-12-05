import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { WorkerAction } from '@devflow/api-contract/daemon/workers/orchestrate'
import { conversationEvents } from '@devflow/db/tables/conversation-events'
import { organizations } from '@devflow/db/tables/organizations'
import { projects } from '@devflow/db/tables/projects'
import { queuedMessages } from '@devflow/db/tables/queued-messages'
import { repositoryLocationsForUserForHost } from '@devflow/db/tables/repository-locations-for-user-for-host'
import { sessions } from '@devflow/db/tables/sessions'
import { taskUserSettings } from '@devflow/db/tables/task-user-settings'
import { tasks } from '@devflow/db/tables/tasks'
import { workerOrchestrationCommands as commands } from '@devflow/db/tables/worker-orchestration-commands'
import { workspaces } from '@devflow/db/tables/workspaces'
import { call } from '@orpc/server'
import { and, eq, sql } from 'drizzle-orm'
import { uuidv7 } from 'uuidv7'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { setWorkerJournalRuntime } from '../../src/devflow/worker-journal'
import { flushPendingWorkerScripts } from '../../src/devflow/worker-script-outbox'
import { startWorkerRuntime } from '../../src/devflow/worker-supervisor-runtime'
import { orchestrateWorkersProcedure } from '../../src/orpc/daemon/workers/orchestrate'
import { createMockDaemonContext, createMockS3Service } from '../mocks'
import { requireExternalTestServices } from '../utils/external-test-services'
import { createTestDb, type TestDb } from '../utils/test-db'

await requireExternalTestServices()

let fixture: TestDb
let runtime: Awaited<ReturnType<typeof startWorkerRuntime>>
let directory: string
const actor = { organizationId: uuidv7(), userId: uuidv7(), hostId: uuidv7() }
const recipe = {
	remoteUrl: 'git@devflow.test:fixtures/project.git',
	repositoryIdentity: 'devflow.test/fixtures/project',
	defaultBranch: 'main',
	default: true,
	branch: 'parent-branch',
	autoPushBranch: false,
	copyGlobs: [],
}
beforeAll(async () => {
	fixture = await createTestDb('worker_orchestration')
	directory = await mkdtemp(join(tmpdir(), 'devflow-orchestration-'))
	runtime = await startWorkerRuntime(directory, async () => 'inactive')
	setWorkerJournalRuntime(runtime)
	await fixture.db
		.insert(organizations)
		.values({ id: actor.organizationId, name: 'Test', workos_organization_id: uuidv7() })
	await fixture.db.insert(repositoryLocationsForUserForHost).values({
		organization_id: actor.organizationId,
		user_id: actor.userId,
		host_id: actor.hostId,
		repository_identity: recipe.repositoryIdentity,
		source_kind: 'managed_clone',
	})
}, 60_000)
afterAll(async () => {
	setWorkerJournalRuntime(undefined)
	await runtime?.stop()
	await fixture?.cleanup()
	if (directory) await rm(directory, { recursive: true, force: true })
})
async function projectTask() {
	const projectId = uuidv7()
	const taskId = uuidv7()
	const sessionId = uuidv7()
	const owner = {
		organization_id: actor.organizationId,
		created_by: actor.userId,
		resource_owner_user_id: actor.userId,
	}
	await fixture.db
		.insert(projects)
		.values({ ...owner, id: projectId, name: 'Fixture project', repositories: [recipe] })
	await fixture.db
		.insert(workspaces)
		.values({ ...owner, id: taskId, name: 'Parent workspace', project_id: projectId, repositories: [recipe] })
	await fixture.db.insert(tasks).values({
		...owner,
		id: taskId,
		name: 'Parent',
		project_id: projectId,
		workspace_id: taskId,
		sandbox: 'vm-task',
		vm_cpus: 2,
		vm_memory_gib: 4,
	})
	await fixture.db.insert(sessions).values({
		...owner,
		id: sessionId,
		host_id: actor.hostId,
		task_id: taskId,
		status: 'running',
		coding_agent: 'codelayer',
		provider: 'codex',
		model: 'fixture-model',
		working_directory: '.',
		permissions_mode: 'default',
	})
	return { projectId, taskId, sessionId }
}
function run(sessionId: string, action: WorkerAction, auth = actor) {
	const context = createMockDaemonContext({
		auth,
		services: { db: fixture.db, dbReadReplica: fixture.db, s3: createMockS3Service() },
	})
	return call(orchestrateWorkersProcedure, { sessionId, action }, { context })
}

test('a project agent spawns one child, inherits its settings, delivers followups and reads the reply', async () => {
	const { sessionId, taskId, projectId } = await projectTask()
	await fixture.db.insert(taskUserSettings).values({
		task_id: taskId,
		organization_id: actor.organizationId,
		user_id: actor.userId,
		github_use_host_login: true,
	})
	const spawn = { kind: 'spawn', key: 'implementation', prompt: 'Implement the project change' } as const
	const [first, retry] = await Promise.all([run(sessionId, spawn), run(sessionId, spawn)])
	expect(first).toEqual(retry)
	await expect(run(sessionId, { ...spawn, prompt: 'different' })).rejects.toMatchObject({ code: 'CONFLICT' })
	const workerId = first.workerId
	const primary = first.sessionId!
	expect(await fixture.db.select().from(tasks).where(eq(tasks.id, workerId))).toMatchObject([
		{
			workspace_id: workerId,
			project_id: projectId,
			worker_state: 'running',
			worker_session_id: primary,
			sandbox: 'vm-task',
			vm_cpus: 2,
			vm_memory_gib: 4,
		},
	])
	expect(await fixture.db.select().from(sessions).where(eq(sessions.id, primary))).toMatchObject([
		{
			status: 'ready_for_launch',
			provider: 'codex',
			model: 'fixture-model',
			permissions_mode: 'default',
			host_id: actor.hostId,
		},
	])
	expect(
		await fixture.db.select().from(taskUserSettings).where(eq(taskUserSettings.task_id, workerId)),
	).toMatchObject([{ github_use_host_login: true }])
	expect((await run(sessionId, { kind: 'list' })).workers?.map((worker) => worker.workerId)).toEqual([workerId])
	const deliver = { kind: 'prompt', key: 'review', workerId, prompt: 'Review the diff' } as const
	expect(await run(sessionId, deliver)).toMatchObject({ delivery: 'queued' })
	expect(await run(sessionId, deliver)).toMatchObject({ delivery: 'queued' })
	expect(await fixture.db.select().from(queuedMessages).where(eq(queuedMessages.session_id, primary))).toHaveLength(1)
	await fixture.db
		.update(sessions)
		.set({ status: 'ready_for_input', coding_agent_session_id: 'native-child' })
		.where(eq(sessions.id, primary))
	await fixture.db.insert(conversationEvents).values({
		session_id: primary,
		task_id: workerId,
		organization_id: actor.organizationId,
		resource_owner_user_id: actor.userId,
		role: 'assistant',
		event_type: 'message',
		content: 'Review finished.',
	})
	const status = await run(sessionId, { kind: 'status', workerId })
	expect(status).toMatchObject({
		workerState: 'running',
		agentStatus: 'ready_for_input',
		lastReply: 'Review finished.',
	})
	expect(await run(sessionId, { ...deliver, key: 'after-review', prompt: 'Apply the review' })).toMatchObject({
		delivery: 'resuming',
	})
	expect(await fixture.db.select().from(sessions).where(eq(sessions.id, primary))).toMatchObject([
		{
			status: 'resuming',
			prompt: expect.stringContaining('Next instruction from the parent task:\nApply the review'),
		},
	])
	const other = await projectTask()
	await expect(run(other.sessionId, { kind: 'status', workerId })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	await expect(run(sessionId, spawn, { ...actor, hostId: uuidv7() })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	await fixture.db.update(tasks).set({ worker_state: 'killed' }).where(eq(tasks.id, workerId))
	await expect(run(sessionId, { ...deliver, key: 'after-kill' })).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('a script-only request survives a fresh parent session and has no child model session', async () => {
	const { sessionId, taskId } = await projectTask()
	const dispatch = {
		kind: 'run_script',
		key: 'job',
		source: 'export default async () => 7',
		input: { expected: 7 },
	} as const
	const result = await run(sessionId, dispatch)
	expect(result).toMatchObject({ workerId: taskId, scripts: { jobId: result.jobId, status: 'queued' } })
	expect(await run(sessionId, { ...dispatch, workerId: taskId, onInterrupt: 'pause' })).toEqual(result)
	await expect(run(sessionId, { ...dispatch, source: 'different' })).rejects.toMatchObject({ code: 'CONFLICT' })
	expect(await fixture.db.select().from(sessions).where(eq(sessions.task_id, taskId))).toHaveLength(1)
	const fresh = uuidv7()
	await fixture.db.insert(sessions).values({
		id: fresh,
		organization_id: actor.organizationId,
		created_by: actor.userId,
		resource_owner_user_id: actor.userId,
		host_id: actor.hostId,
		task_id: taskId,
		status: 'running',
		working_directory: '.',
	})
	expect(await run(fresh, { kind: 'status', jobId: result.jobId })).toMatchObject({
		workerId: taskId,
		scripts: { job: { jobId: result.jobId }, checkpoints: [] },
	})
	expect(await run(fresh, { kind: 'status' })).toMatchObject({
		scripts: { jobs: [{ jobId: result.jobId }], nextAfterJobId: result.jobId },
	})
	expect(await run(fresh, { kind: 'status', afterJobId: result.jobId })).toMatchObject({
		scripts: { jobs: [], nextAfterJobId: null },
	})
	await expect(run(fresh, { kind: 'resume_script', jobId: uuidv7() })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	const claim = await runtime.claimScript(taskId)
	if (!claim || claim.jobId !== result.jobId) throw new Error('Script claim did not match the accepted job')
	for (let step = 1; step <= 51; step++)
		await runtime.checkpointScript(taskId, claim.jobId, claim.lease, step, { step }, step)
	expect(await run(fresh, { kind: 'status', jobId: claim.jobId })).toMatchObject({ scripts: { nextAfter: 50 } })
	expect(await run(fresh, { kind: 'status', jobId: claim.jobId, after: 50 })).toMatchObject({
		scripts: { checkpoints: [{ version: 51, state: { step: 51 }, output: 51 }], nextAfter: null },
	})
	await runtime.finishScript(taskId, claim.jobId, claim.lease, { result: 7 })
	await expect(run(fresh, { kind: 'resume_script', jobId: claim.jobId })).rejects.toMatchObject({ code: 'CONFLICT' })
	const other = await projectTask()
	await expect(run(other.sessionId, { kind: 'status', workerId: taskId, jobId: result.jobId })).rejects.toMatchObject(
		{ code: 'NOT_FOUND' },
	)
	await fixture.db.update(sessions).set({ status: 'interrupted' }).where(eq(sessions.id, fresh))
	await expect(run(fresh, { ...dispatch, key: 'late' })).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('the outbox binds a job to its target and survives both an unavailable runtime and a lost acknowledgement', async () => {
	const { sessionId, taskId } = await projectTask()
	const child = await run(sessionId, { kind: 'spawn', key: 'child', prompt: 'Prepare a local fixture' })
	const dispatch = {
		kind: 'run_script',
		key: 'recovered',
		workerId: child.workerId,
		source: 'export default () => 9',
		input: { value: 9 },
	} as const
	setWorkerJournalRuntime(undefined)
	const accepted = await run(sessionId, dispatch)
	const jobId = accepted.jobId
	if (!jobId) throw new Error('Missing accepted job ID')
	expect(accepted).toMatchObject({ scripts: { jobId, status: 'pending_delivery' } })
	expect(await run(sessionId, { kind: 'status', workerId: child.workerId })).toMatchObject({
		scripts: { jobs: [{ jobId, status: 'pending_delivery' }], runtimeUnavailable: true },
	})
	await expect(run(sessionId, { ...dispatch, workerId: taskId })).rejects.toMatchObject({ code: 'CONFLICT' })
	expect(await run(sessionId, { kind: 'status', workerId: child.workerId, jobId })).toMatchObject({
		scripts: { job: { jobId, status: 'pending_delivery' } },
	})
	const key = and(eq(commands.parent_task_id, taskId), eq(commands.request_key, dispatch.key))
	const [pending] = await fixture.db.select().from(commands).where(key)
	expect(pending?.pending_script?.definitionJson).toContain(dispatch.source)
	await runtime.stop()
	runtime = await startWorkerRuntime(directory, async () => 'inactive')
	setWorkerJournalRuntime(runtime)
	// Force a failure after SQLite accepted the job, before the PostgreSQL acknowledgement commits.
	await fixture.db.execute(sql`CREATE FUNCTION fail_worker_ack() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'lost acknowledgement'; END; $$`)
	await fixture.db
		.execute(sql`CREATE TRIGGER lose_ack BEFORE UPDATE OF pending_script ON worker_orchestration_commands
		FOR EACH ROW WHEN (NEW.pending_script IS NULL) EXECUTE FUNCTION fail_worker_ack()`)
	await expect(run(sessionId, dispatch)).rejects.toThrow()
	expect(await runtime.readScript(child.workerId, jobId)).toMatchObject({ jobId, status: 'queued' })
	expect(await runtime.readScript(taskId, jobId)).toBeNull()
	expect((await fixture.db.select().from(commands).where(key))[0]?.pending_script).toBeTruthy()
	await fixture.db.execute(sql`DROP TRIGGER lose_ack ON worker_orchestration_commands`)
	// A fresh supervisor scan, without another tool call, redelivers this exact ID and clears the outbox.
	await runtime.stop()
	runtime = await startWorkerRuntime(directory, async () => 'inactive')
	setWorkerJournalRuntime(runtime)
	await fixture.db
		.update(commands)
		.set({ script_due_at: new Date(0) })
		.where(key)
	await flushPendingWorkerScripts(fixture.db)
	expect(await runtime.listScripts(child.workerId)).toMatchObject([{ jobId, status: 'queued', attempts: 0 }])
	expect((await fixture.db.select().from(commands).where(key))[0]).toMatchObject({
		pending_script: null,
		script_due_at: null,
		script_delivery_error: null,
	})
})
