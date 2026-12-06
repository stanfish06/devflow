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
import { hash } from 'ohash'
import { uuidv7 } from 'uuidv7'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { setWorkerJournalRuntime } from '../../src/devflow/worker-journal'
import { flushPendingWorkerScripts } from '../../src/devflow/worker-script-outbox'
import { startWorkerRuntime } from '../../src/devflow/worker-supervisor-runtime'
import { orchestrateWorkersProcedure } from '../../src/orpc/daemon/workers/orchestrate'
import { workerRecoveryContextProcedure } from '../../src/orpc/daemon/workers/recovery-context'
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
function run(sessionId: string, action: WorkerAction, auth = actor, runId?: string) {
	const context = createMockDaemonContext({
		auth,
		services: { db: fixture.db, dbReadReplica: fixture.db, s3: createMockS3Service() },
	})
	return call(
		orchestrateWorkersProcedure,
		{ sessionId, action },
		{ context: { ...context, headers: runId ? { 'x-devflow-worker-run': runId } : undefined } },
	)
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
			prompt: 'Apply the review',
		},
	])
	expect(await run(sessionId, { kind: 'status', workerId: workerId.toUpperCase() })).toMatchObject({
		workerId,
		lastReply: 'Review finished.',
	})
	await expect(run(sessionId, { kind: 'prompt', key: 'bad\0key', workerId, prompt: 'hi' })).rejects.toMatchObject({
		code: 'BAD_REQUEST',
	})
	await expect(run(sessionId, { kind: 'spawn', key: 'invalid', prompt: 'hi\0there' })).rejects.toMatchObject({
		code: 'BAD_REQUEST',
	})
	const other = await projectTask()
	await expect(run(other.sessionId, { kind: 'status', workerId })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	await expect(run(sessionId, spawn, { ...actor, hostId: uuidv7() })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	await fixture.db.update(tasks).set({ worker_state: 'killed' }).where(eq(tasks.id, workerId))
	await expect(run(sessionId, { ...deliver, key: 'after-kill' })).rejects.toMatchObject({ code: 'CONFLICT' })
	// A committed receipt is readable after the submitting turn ends.
	await fixture.db.update(sessions).set({ status: 'ready_for_input' }).where(eq(sessions.id, sessionId))
	expect(await run(sessionId, spawn)).toEqual(first)
	expect(await run(sessionId, deliver)).toMatchObject({ delivery: 'queued' })
	await fixture.db.delete(tasks).where(eq(tasks.id, workerId))
	await fixture.db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, sessionId))
	await expect(run(sessionId, spawn)).rejects.toMatchObject({ code: 'NOT_FOUND' })
	expect((await run(sessionId, { kind: 'list' })).workers).toEqual([])
	expect(
		await fixture.db
			.select()
			.from(commands)
			.where(and(eq(commands.parent_task_id, taskId), eq(commands.request_key, spawn.key))),
	).toHaveLength(1)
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
	await expect(run(fresh, { kind: 'status', after: 0 })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
	await expect(run(fresh, { kind: 'status', jobId: result.jobId, afterJobId: result.jobId })).rejects.toMatchObject({
		code: 'BAD_REQUEST',
	})
	expect(await run(fresh, { kind: 'status', jobId: result.jobId?.toUpperCase() })).toMatchObject({
		scripts: { job: { jobId: result.jobId } },
	})
	await expect(run(fresh, { kind: 'resume_script', jobId: uuidv7() })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	const claim = await runtime.claimScript(taskId)
	if (!claim || claim.jobId !== result.jobId) throw new Error('Script claim did not match the accepted job')
	for (let step = 1; step <= 51; step++)
		await runtime.checkpointScript(taskId, claim.jobId, claim.lease, step, { step }, step)
	expect(await run(fresh, { kind: 'status', jobId: claim.jobId })).toMatchObject({
		scripts: { job: { version: 51 }, checkpoints: [], nextAfter: null },
	})
	expect(await run(fresh, { kind: 'status', jobId: claim.jobId, after: 0 })).toMatchObject({
		scripts: { nextAfter: 50 },
	})
	expect(await run(fresh, { kind: 'status', jobId: claim.jobId, after: 50 })).toMatchObject({
		scripts: { checkpoints: [{ version: 51, state: { step: 51 }, output: 51 }], nextAfter: null },
	})
	// Commit another step between the status and history reads to exercise the snapshot boundary.
	setWorkerJournalRuntime({
		...runtime,
		scriptCheckpoints: async (...parameters) => {
			await runtime.checkpointScript(taskId, claim.jobId, claim.lease, 52, { step: 52 }, 52)
			return runtime.scriptCheckpoints(...parameters)
		},
	})
	try {
		expect(await run(fresh, { kind: 'status', jobId: claim.jobId, after: 50 })).toMatchObject({
			scripts: { job: { version: 51 }, checkpoints: [{ version: 51 }], nextAfter: null },
		})
	} finally {
		setWorkerJournalRuntime(runtime)
	}
	expect(await run(fresh, { kind: 'status', jobId: claim.jobId, after: 51 })).toMatchObject({
		scripts: { job: { version: 52 }, checkpoints: [{ version: 52 }] },
	})
	await runtime.finishScript(taskId, claim.jobId, claim.lease, { result: 7 })
	await expect(run(fresh, { kind: 'resume_script', jobId: claim.jobId })).rejects.toMatchObject({ code: 'CONFLICT' })
	const other = await projectTask()
	await expect(run(other.sessionId, { kind: 'status', workerId: taskId, jobId: result.jobId })).rejects.toMatchObject(
		{ code: 'NOT_FOUND' },
	)
	await fixture.db.update(sessions).set({ status: 'interrupted' }).where(eq(sessions.id, fresh))
	await expect(run(fresh, { ...dispatch, key: 'late' })).rejects.toMatchObject({ code: 'CONFLICT' })
	await fixture.db
		.update(tasks)
		.set({ worker_state: 'running', worker_session_id: sessionId })
		.where(eq(tasks.id, taskId))
	await expect(run(fresh, { kind: 'status' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	expect(await run(sessionId, { kind: 'status', jobId: claim.jobId })).toMatchObject({
		scripts: { job: { status: 'completed' } },
	})
	const token = uuidv7()
	await fixture.db.update(sessions).set({ worker_run_id: token }).where(eq(sessions.id, sessionId))
	await expect(run(sessionId, { ...dispatch, key: 'stale' }, actor, uuidv7())).rejects.toMatchObject({
		code: 'CONFLICT',
	})
	expect(await run(sessionId, { kind: 'status', jobId: claim.jobId }, actor, uuidv7())).toMatchObject({
		scripts: { job: { status: 'completed' } },
	})
	expect(await run(sessionId, { ...dispatch, key: 'authorized' }, actor, token)).toMatchObject({
		workerId: taskId,
		scripts: { status: 'queued' },
	})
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
	const claim = await runtime.claimScript(child.workerId)
	if (!claim) throw new Error('Missing accepted child job')
	await runtime.checkpointScript(child.workerId, jobId, claim.lease, 1, { step: 1 }, 'first')
	expect(await run(sessionId, { kind: 'status', workerId: child.workerId, jobId, after: 0 })).toMatchObject({
		scripts: {
			job: { version: 1, status: 'running' },
			checkpoints: [{ version: 1, state: { step: 1 }, output: 'first' }],
		},
	})
	await fixture.db
		.update(tasks)
		.set({ worker_state: 'killed', worker_session_id: sessionId })
		.where(eq(tasks.id, taskId))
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
	expect(await runtime.listScripts(child.workerId)).toMatchObject([{ jobId, version: 1, attempts: 1 }])
	expect((await fixture.db.select().from(commands).where(key))[0]).toMatchObject({
		pending_script: null,
		script_due_at: null,
		script_delivery_error: null,
	})
})

test('missing native threads recover the actual composer instruction on the assigned worker host', async () => {
	const parent = await projectTask()
	const worker = await run(parent.sessionId, { kind: 'spawn', key: 'recover', prompt: 'Update the tests' })
	const sessionId = worker.sessionId!
	const read = (id: string, auth = actor, generation?: string) =>
		call(
			workerRecoveryContextProcedure,
			{ sessionId: id },
			{
				context: {
					...createMockDaemonContext({
						auth,
						services: { db: fixture.db, dbReadReplica: fixture.db, s3: createMockS3Service() },
					}),
					headers: generation ? new Headers({ 'x-devflow-worker-run': generation }) : new Headers(),
				},
			},
		)
	await expect(read(parent.sessionId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
	await expect(read(sessionId, { ...actor, hostId: uuidv7() })).rejects.toMatchObject({ code: 'NOT_FOUND' })
	await fixture.db.insert(conversationEvents).values({
		session_id: sessionId,
		task_id: worker.workerId,
		organization_id: actor.organizationId,
		resource_owner_user_id: actor.userId,
		role: 'user',
		event_type: 'message',
		user_id: actor.userId,
		content: 'resume',
	})
	const batch = '<message from="Alex">\n' + 'review the issue '.repeat(2500) + '\n</message>\n\nresume'
	await fixture.db.update(sessions).set({ prompt: batch }).where(eq(sessions.id, sessionId))
	const { prompt } = await read(sessionId)
	expect(prompt).toContain('Update the tests')
	expect(prompt.endsWith('Latest user instruction:\n' + batch)).toBe(true)
	const [recovery] = await fixture.db
		.update(sessions)
		.set({ status: 'resuming' })
		.where(eq(sessions.id, sessionId))
		.returning({ run: sessions.worker_run_id })
	const generation = recovery!.run!
	await fixture.db.update(sessions).set({ worker_recovery_run_id: generation }).where(eq(sessions.id, sessionId))
	const restarted = await read(sessionId, actor, generation)
	expect(restarted.prompt).toContain('Input of the interrupted turn:\n' + batch)
	expect(restarted.prompt.endsWith('Latest user instruction:\nResume the worker from its execution journal.')).toBe(
		true,
	)
})

test('outbox terminates a malformed receipt and reconciles a previously paused worker before submitting the next job', async () => {
	const { sessionId, taskId } = await projectTask()
	const dispatch = { kind: 'run_script', key: 'first', source: 'export default () => 42' } as const
	setWorkerJournalRuntime(undefined)
	try {
		await run(sessionId, dispatch)
		await run(sessionId, { ...dispatch, key: 'second' })
	} finally {
		setWorkerJournalRuntime(runtime)
	}
	await fixture.db
		.update(commands)
		.set({
			pending_script: sql`jsonb_set(${commands.pending_script}, '{definitionJson}', to_jsonb('invalid'::text))`,
		})
		.where(and(eq(commands.parent_task_id, taskId), eq(commands.request_key, 'first')))
	await fixture.db
		.update(commands)
		.set({ script_due_at: new Date(0) })
		.where(eq(commands.parent_task_id, taskId))
	await runtime.setScriptMode(taskId, 'paused')
	await flushPendingWorkerScripts(fixture.db)
	const receipts = await fixture.db
		.select()
		.from(commands)
		.where(eq(commands.parent_task_id, taskId))
		.orderBy(commands.request_key)
	expect(receipts).toMatchObject([
		{ pending_script: null, script_due_at: null, script_delivery_error: 'Stored script definition is invalid.' },
		{ pending_script: null, script_due_at: null, script_delivery_error: null },
	])
	expect(await runtime.listScripts(taskId)).toMatchObject([{ jobId: receipts[1]?.result_id, status: 'queued' }])
})

test('repairs a lost delivery acknowledgement without disclosing data after the child becomes inaccessible', async () => {
	const parent = await projectTask()
	const spawned = await run(parent.sessionId, { kind: 'spawn', key: 'worker', prompt: 'Analyze the task' })
	const dispatch = {
		kind: 'run_script',
		workerId: spawned.workerId,
		key: 'count',
		source: 'export default () => 1',
	} as const
	setWorkerJournalRuntime(undefined)
	let jobId: string
	try {
		jobId = (await run(parent.sessionId, dispatch)).jobId!
	} finally {
		setWorkerJournalRuntime(runtime)
	}
	await runtime.submitScript(spawned.workerId, { jobId, source: dispatch.source, input: null })
	setWorkerJournalRuntime({
		...runtime,
		async readScript(workerId, id) {
			const job = await runtime.readScript(workerId, id)
			// Remove access after the RPC reserved the receipt but before its SQLite read returns.
			await fixture.db.update(sessions).set({ archived: true }).where(eq(sessions.id, spawned.sessionId!))
			return job
		},
	})
	try {
		await expect(run(parent.sessionId, dispatch)).rejects.toMatchObject({ code: 'NOT_FOUND' })
	} finally {
		setWorkerJournalRuntime(runtime)
	}
	const [receipt] = await fixture.db.select().from(commands).where(eq(commands.result_id, jobId))
	expect(receipt).toMatchObject({ pending_script: null, script_due_at: null, script_delivery_error: null })
})

test('replays old mixed-case worker IDs and preserves the original child and job', async () => {
	const { sessionId, taskId } = await projectTask()
	const worker = await run(sessionId, { kind: 'spawn', key: 'child', prompt: 'Complete the project task' })
	const workerId = worker.workerId.replace(/[a-f]/g, (letter, index: number) =>
		index % 2 ? letter : letter.toUpperCase(),
	)
	const prompt = { kind: 'prompt', key: 'prompt', workerId, prompt: 'Check the change' } as const
	const script = { kind: 'run_script', key: 'script', workerId, source: 'export default () => 1' } as const
	for (const action of [prompt, script]) {
		const original = await run(sessionId, action)
		const legacyHash = hash(
			action.kind === 'run_script' ? { ...action, input: null, onInterrupt: 'pause' } : action,
		)
		const receipt = and(eq(commands.parent_task_id, taskId), eq(commands.request_key, action.key))
		await fixture.db.update(commands).set({ request_hash: legacyHash }).where(receipt)
		expect(await run(sessionId, action)).toEqual(original)
		expect(await run(sessionId, { ...action, workerId: worker.workerId })).toEqual(original)
	}
	expect(
		await fixture.db.select().from(queuedMessages).where(eq(queuedMessages.session_id, worker.sessionId!)),
	).toHaveLength(1)
	expect(await runtime.listScripts(worker.workerId)).toHaveLength(1)
	await fixture.db
		.update(sessions)
		.set({ status: 'ready_for_input', coding_agent_session_id: null })
		.where(eq(sessions.id, worker.sessionId!))
	await run(sessionId, { ...prompt, key: 'idle-followup', prompt: 'Address feedback' })
	expect((await fixture.db.select().from(sessions).where(eq(sessions.id, worker.sessionId!)))[0]).toMatchObject({
		prompt: 'Address feedback',
		status: 'resuming',
	})
})

test('inspection preserves full large checkpoint values through bounded JSON slices', async () => {
	const { sessionId, taskId } = await projectTask()
	const { jobId } = await run(sessionId, { kind: 'run_script', key: 'large', source: 'export default () => 1' })
	const claim = await runtime.claimScript(taskId)
	if (!jobId || !claim) throw new Error('Missing test job')
	const large = '📐'.repeat(3_177)
	await runtime.checkpointScript(taskId, jobId, claim.lease, 1, large, large)
	await runtime.finishScript(taskId, jobId, claim.lease, { result: large })
	const json = JSON.stringify(large)
	const reference = { characters: json.length }
	expect(await run(sessionId, { kind: 'status', jobId })).toMatchObject({
		scripts: {
			job: { state: null, result: null, omitted: { state: reference, result: reference } },
			checkpoints: [],
		},
	})
	expect(await run(sessionId, { kind: 'status', jobId, after: 0 })).toMatchObject({
		scripts: {
			checkpoints: [{ version: 1, state: null, output: null, omitted: { state: reference, output: reference } }],
		},
	})
	for (const field of ['state', 'output', 'result'] as const) {
		let offset = 0
		while (offset < json.length) {
			const fragment = json.slice(offset, offset + 2048)
			const end = offset + fragment.length
			const slice = { field, version: field === 'result' ? undefined : 1, offset }
			expect(await run(sessionId, { kind: 'status', jobId, slice })).toMatchObject({
				scripts: {
					slice: {
						field,
						offset,
						text: fragment,
						characters: json.length,
						nextOffset: end === json.length ? null : end,
					},
				},
			})
			offset = end
		}
	}
	await expect(run(sessionId, { kind: 'status', jobId, slice: { field: 'output' } })).rejects.toMatchObject({
		code: 'BAD_REQUEST',
	})
	await expect(
		run(sessionId, { kind: 'status', jobId, slice: { field: 'result', version: 1 } }),
	).rejects.toMatchObject({ code: 'BAD_REQUEST' })
})
