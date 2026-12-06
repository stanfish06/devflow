import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SaveTaskDraftInputSchema } from '@devflow/api-contract/api/tasks/saveDraft'
import { artifacts } from '@devflow/db/tables/artifacts'
import { conversationEvents } from '@devflow/db/tables/conversation-events'
import { onlineHosts } from '@devflow/db/tables/online-hosts'
import { organizations } from '@devflow/db/tables/organizations'
import { projects } from '@devflow/db/tables/projects'
import { queuedMessages } from '@devflow/db/tables/queued-messages'
import { repositoryLocationsForUserForHost } from '@devflow/db/tables/repository-locations-for-user-for-host'
import { sessions } from '@devflow/db/tables/sessions'
import { taskLaunches } from '@devflow/db/tables/task-launches'
import { tasks } from '@devflow/db/tables/tasks'
import { userSettings } from '@devflow/db/tables/user-settings'
import { workerJournalEvents } from '@devflow/db/tables/worker-journal-events'
import { workspaceLocationsForUserForHost } from '@devflow/db/tables/workspace-locations-for-user-for-host'
import { workspaceRepositoryStatusForUserForHost } from '@devflow/db/tables/workspace-repository-status-for-user-for-host'
import { workspaces } from '@devflow/db/tables/workspaces'
import { ORPCError } from '@orpc/client'
import { call } from '@orpc/server'
import { eq } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { Effect, Layer } from 'effect'
import { uuidv7 } from 'uuidv7'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import type z from 'zod/v4'

import { recoverLostWorker } from '../../src/devflow/worker-control'
import { flushPendingWorkerJournals, setWorkerJournalRuntime } from '../../src/devflow/worker-journal'
import { startWorkerRuntime } from '../../src/devflow/worker-supervisor-runtime'
import {
	type GenerateSessionTitleInput,
	SessionTitleGeneration,
} from '../../src/effects/services/session-title-generation/session-title-generation.service'
import { forkSessionProcedure } from '../../src/orpc/api/sessions/fork'
import { controlWorkerProcedure } from '../../src/orpc/api/tasks/controlWorker'
import { saveTaskDraftProcedure as liveSaveTaskDraft } from '../../src/orpc/api/tasks/saveDraft'
import { createTaskV2Procedure as liveCreateTaskV2 } from '../../src/orpc/api/tasks/v2/create.effect'
import { createEventProcedure } from '../../src/orpc/daemon/sessions/events/create'
import { updateSessionProcedure } from '../../src/orpc/daemon/sessions/update'
import { createMockApiContext, createMockDaemonAuth, createMockDaemonContext, createMockS3Service } from '../mocks'
import { bindProcedureToRuntime, createRuntimeWithTestPostgresLayer } from '../utils/effect-procedure-test-runtime'
import { requireExternalTestServices } from '../utils/external-test-services'
import { createTestDb } from '../utils/test-db'

await requireExternalTestServices()

function boardDraft(actor: { projectId: string; hostId: string }, taskId: string, durableWorker: boolean) {
	return {
		id: taskId,
		name: 'Board draft',
		durableWorker,
		slug: null,
		defaultWorkingDirectory: null,
		ticketId: null,
		ticketDescription: null,
		ticketProvider: null,
		githubConnectionId: null,
		ticketRepositoryId: null,
		ticketRepositoryFullName: null,
		workflowType: 'oneshot',
		worktreeTiming: 'now',
		autoAdvanceQuestionsToResearch: false,
		autoAdvanceResearchToDesign: false,
		autoAdvancePlanToWorktree: false,
		autoAdvanceWorktreeToImplementation: false,
		autoAdvanceImplementationToPr: false,
		status: 'todo',
		draftLaunch: {
			version: 2,
			prompt: 'Add retries',
			attachments: [],
			target: { kind: 'project', projectId: actor.projectId },
			hostId: actor.hostId,
			settings: {
				agent: 'claude',
				model: 'opus',
				effort: null,
				fastMode: false,
				permissionsMode: 'default',
			},
			taskSize: 'unknown',
			smallAutoAdvance: true,
			vmMemoryGiB: 24,
		},
	} satisfies z.input<typeof SaveTaskDraftInputSchema>
}

const repository = {
	remoteUrl: 'git@github.com:devflow/syncopate.git',
	repositoryIdentity: 'github.com/devflow/syncopate',
	defaultBranch: 'main',
	branch: 'workspace-test',
	default: true as const,
	autoPushBranch: false,
	copyGlobs: [] as string[],
}

describe('tasks v2 create', () => {
	let journal: Awaited<ReturnType<typeof startWorkerRuntime>>
	let journalDirectory: string
	let db: PostgresJsDatabase
	let cleanup: (() => Promise<void>) | undefined
	let runtime: ReturnType<typeof createRuntimeWithTestPostgresLayer> | undefined
	let createTaskV2: typeof liveCreateTaskV2
	let saveTaskDraft: typeof liveSaveTaskDraft
	const scheduledTitleGenerations: GenerateSessionTitleInput[] = []

	const services = {
		s3: createMockS3Service(),
		get db() {
			return db
		},
		get dbReadReplica() {
			return db
		},
	}

	beforeAll(async () => {
		const testDb = await createTestDb('tasks-v2-create')
		journalDirectory = await mkdtemp(join(tmpdir(), 'devflow-task-procedure-'))
		journal = await startWorkerRuntime(journalDirectory, async () => 'inactive')
		setWorkerJournalRuntime(journal)
		db = testDb.db
		cleanup = testDb.cleanup
		runtime = createRuntimeWithTestPostgresLayer(db, {
			sessionTitleGeneration: Layer.succeed(SessionTitleGeneration, {
				scheduleGeneration: (input) =>
					Effect.promise(async () => {
						const [session] = await db.select().from(sessions).where(eq(sessions.id, input.sessionId))
						expect(session).toMatchObject({ title: null, prompt: input.prompt })
						scheduledTitleGenerations.push(input)
					}),
			}),
		})
		createTaskV2 = bindProcedureToRuntime(liveCreateTaskV2, runtime)
		saveTaskDraft = bindProcedureToRuntime(liveSaveTaskDraft, runtime)
	}, 60_000)

	afterAll(async () => {
		await runtime?.dispose()
		await cleanup?.()
		setWorkerJournalRuntime(undefined)
		await journal?.stop()
		if (journalDirectory) await rm(journalDirectory, { recursive: true, force: true })
	}, 30_000)

	beforeEach(() => {
		scheduledTitleGenerations.length = 0
	})

	async function setupActor(enabled = true, projectRepository = repository) {
		const organizationId = uuidv7()
		const userId = `user-${uuidv7()}`
		const hostId = `host-${uuidv7()}`
		const projectId = uuidv7()
		await db
			.insert(organizations)
			.values({ id: organizationId, name: 'V2 task test', workos_organization_id: `workos-${organizationId}` })
		await db
			.insert(userSettings)
			.values({ organization_id: organizationId, user_id: userId, projects_v2_enabled: enabled })
		await db
			.insert(onlineHosts)
			.values({ organization_id: organizationId, user_id: userId, host_id: hostId, status: 'online' })
		await db.insert(projects).values({
			id: projectId,
			organization_id: organizationId,
			name: 'Test project',
			created_by: userId,
			resource_owner_user_id: userId,
			repositories: [{ ...projectRepository, default: true }],
		})
		await db.insert(repositoryLocationsForUserForHost).values({
			organization_id: organizationId,
			user_id: userId,
			host_id: hostId,
			repository_identity: repository.repositoryIdentity,
			source_kind: 'filesystem',
			source_path: '/home/user/projects/syncopate',
		})
		const auth = {
			userId,
			organizationId,
			workosOrganizationId: `workos-${organizationId}`,
			role: '',
			roles: [] as string[],
			permissions: [] as string[],
			entitlements: [] as string[],
			sessionId: 'session',
		}
		return { organizationId, userId, hostId, projectId, context: createMockApiContext({ auth, services }) }
	}

	async function setupCollaborator(actor: Awaited<ReturnType<typeof setupActor>>) {
		const userId = `user-${uuidv7()}`
		const hostId = `host-${uuidv7()}`
		await db
			.insert(userSettings)
			.values({ organization_id: actor.organizationId, user_id: userId, projects_v2_enabled: true })
		await db
			.insert(onlineHosts)
			.values({ organization_id: actor.organizationId, user_id: userId, host_id: hostId, status: 'online' })
		await db.insert(repositoryLocationsForUserForHost).values({
			organization_id: actor.organizationId,
			user_id: userId,
			host_id: hostId,
			repository_identity: repository.repositoryIdentity,
			source_kind: 'managed_clone',
			source_path: null,
		})
		const context = createMockApiContext({
			auth: {
				userId,
				organizationId: actor.organizationId,
				workosOrganizationId: `workos-${actor.organizationId}`,
				role: '',
				roles: [],
				permissions: [],
				entitlements: [],
				sessionId: 'session',
			},
			services,
		})
		return { userId, hostId, context }
	}

	const firstSession = {
		title: null as string | null,
		text: 'implement the feature',
		hostId: '',
		codingAgent: 'claude' as const,
		provider: 'anthropic',
		model: 'opus',
		permissionsMode: 'default' as const,
	}

	test('orders worker outputs and queued prompts across daemon writes, journal delivery and a conversation fork', async () => {
		const actor = await setupActor()
		const taskId = uuidv7(),
			queuedId = uuidv7(),
			outputId = uuidv7()
		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Ordered worker',
				slug: 'ordered-worker',
				repositories: [repository],
				durableWorker: true,
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)
		const [session] = await db
			.update(sessions)
			.set({ status: 'running', coding_agent_session_id: 'local-conversation' })
			.where(eq(sessions.task_id, taskId))
			.returning()
		if (!session) throw new Error('Missing worker session')
		const daemon = {
			context: {
				...createMockDaemonContext({
					auth: createMockDaemonAuth({
						organizationId: actor.organizationId,
						userId: actor.userId,
						hostId: actor.hostId,
					}),
					services,
				}),
				headers: new Headers({ 'x-devflow-worker-run': session.worker_run_id ?? session.id }),
			},
		}
		// Place the persisted clock ahead of wall time, as can happen after a burst or a clock correction.
		await db
			.update(conversationEvents)
			.set({ created_at: BigInt(Date.now() + 30000) })
			.where(eq(conversationEvents.session_id, session.id))
		await call(
			createEventProcedure,
			{
				sessionId: session.id,
				eventId: outputId,
				codingAgentEventId: 'native-output',
				codingAgentSessionId: 'local-conversation',
				eventType: 'message',
				role: 'assistant',
				content: 'local output',
			},
			daemon,
		)
		await db.insert(queuedMessages).values({
			id: queuedId,
			session_id: session.id,
			task_id: taskId,
			organization_id: actor.organizationId,
			resource_owner_user_id: actor.userId,
			user_id: actor.userId,
			content: 'next task',
		})
		await call(updateSessionProcedure, { sessionId: session.id, status: 'ready_for_input' }, daemon)
		const ordered = await db
			.select()
			.from(conversationEvents)
			.where(eq(conversationEvents.session_id, session.id))
			.orderBy(conversationEvents.created_at, conversationEvents.id)
		expect(ordered.map((row) => row.content)).toEqual([firstSession.text, 'local output', 'next task'])
		expect(ordered[2]!.created_at).toBeGreaterThan(ordered[1]!.created_at)
		expect(
			await db.select().from(workerJournalEvents).where(eq(workerJournalEvents.event_id, queuedId)),
		).toMatchObject([{ payload: null, delivered_at: null }])
		await flushPendingWorkerJournals(db)
		expect((await journal.readJournal(taskId)).map(({ event }) => event.content)).toEqual([
			firstSession.text,
			'local output',
			'next task',
		])
		const fork = await call(
			forkSessionProcedure,
			{
				sourceSessionId: session.id,
				forkAtEventId: queuedId,
				text: 'alternate task',
				title: 'Fork',
				archiveSource: false,
			},
			{ context: actor.context },
		)
		expect(
			(await db.select().from(conversationEvents).where(eq(conversationEvents.session_id, fork.session.id))).map(
				(row) => row.content,
			),
		).toContain('local output')
		const concurrent = await Promise.all(
			Array.from({ length: 4 }, (_, index) =>
				db
					.insert(conversationEvents)
					.values({
						task_id: taskId,
						session_id: session.id,
						organization_id: actor.organizationId,
						resource_owner_user_id: actor.userId,
						event_type: 'message',
						role: 'assistant',
						content: `concurrent message ${index}`,
						created_at: 1n,
					})
					.returning({ time: conversationEvents.created_at }),
			),
		)
		const times = concurrent
			.flat()
			.map((row) => row.time)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		expect(times).toEqual([1n, 2n, 3n, 4n].map((offset) => ordered[2]!.created_at + offset))
		await flushPendingWorkerJournals(db)
	})

	test('rotates past failed journal deliveries so another worker can recover its events', async () => {
		const actor = await setupActor()
		const blocked = new Set<string>()
		const getMissing = journal.missingJournalEvents.bind(journal)
		const check = vi.spyOn(journal, 'missingJournalEvents').mockImplementation((id, eventIds) => {
			if (blocked.has(id)) return Promise.reject(new Error('worker unavailable'))
			return getMissing(id, eventIds)
		})
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			let lastTask = ''
			for (let i = 0; i < 9; i++) {
				lastTask = uuidv7()
				await call(
					createTaskV2,
					{
						taskId: lastTask,
						workspaceId: uuidv7(),
						projectId: actor.projectId,
						name: `Journal delivery ${i}`,
						slug: `journal-delivery-${i}`,
						repositories: [repository],
						durableWorker: true,
						firstSession: { ...firstSession, hostId: actor.hostId },
					},
					{ context: actor.context },
				)
				if (i < 8) blocked.add(lastTask)
			}
			setWorkerJournalRuntime(journal)
			await flushPendingWorkerJournals(db)
			expect(await journal.readJournal(lastTask)).toHaveLength(0)
			await flushPendingWorkerJournals(db)
			expect((await journal.readJournal(lastTask)).map((row) => row.event.content)).toEqual([firstSession.text])
			expect(warning).toHaveBeenCalledTimes(8)
		} finally {
			check.mockRestore()
			warning.mockRestore()
			await flushPendingWorkerJournals(db)
		}
	})

	test('atomically creates workspace, task, session, and repository status rows', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		const workspaceId = uuidv7()
		const result = await call(
			createTaskV2,
			{
				taskId,
				workspaceId,
				projectId: actor.projectId,
				name: 'V2 task',
				slug: 'v2-task',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		expect(result.result).toBe('created')
		expect(result.taskId).toBe(taskId)
		expect(result.workspaceId).toBe(workspaceId)

		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task!.project_id).toBe(actor.projectId)
		expect(task!.workspace_id).toBe(workspaceId)
		expect(task!.slug).toBe('v2-task')
		expect(task!.default_working_directory).toBe('~/.devflow/workspaces/v2-task')
		expect(task!.workspace_spec).toBeNull()
		expect(task!.workspace_state).toBeNull()
		expect(task!.is_draft).toBe(false)

		const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		expect(workspace!.project_id).toBe(actor.projectId)

		const statusRows = await db
			.select()
			.from(workspaceRepositoryStatusForUserForHost)
			.where(eq(workspaceRepositoryStatusForUserForHost.workspace_id, workspaceId))
		expect(statusRows).toHaveLength(1)
		expect(statusRows[0]!.status).toBe('setup_requested')
		expect(statusRows[0]!.source_kind).toBe('filesystem')
		expect(statusRows[0]!.source_policy).toBe('filesystem_required')
		expect(statusRows[0]!.source_path).toBe('/home/user/projects/syncopate')

		const locationRows = await db
			.select()
			.from(workspaceLocationsForUserForHost)
			.where(eq(workspaceLocationsForUserForHost.workspace_id, workspaceId))
		expect(locationRows).toHaveLength(1)
		expect(locationRows[0]!.file_path).toBe('~/.devflow/workspaces/v2-task')

		const sessionRows = await db.select().from(sessions).where(eq(sessions.task_id, taskId))
		expect(sessionRows).toHaveLength(1)
		expect(sessionRows[0]!.status).toBe('ready_for_launch')
		expect(sessionRows[0]!.labels).toEqual([{ name: 'rpi:implementation', title: 'implementation' }])
		expect(sessionRows[0]!.working_directory).toBe('~/.devflow/workspaces/v2-task')

		const [launch] = await db.select().from(taskLaunches).where(eq(taskLaunches.task_id, taskId))
		expect(launch!.first_session_id).toBe(sessionRows[0]!.id)
		expect(scheduledTitleGenerations).toEqual([
			{
				sessionId: result.sessionId,
				organizationId: actor.organizationId,
				userId: actor.userId,
				prompt: firstSession.text,
				ticketId: null,
				taskName: 'V2 task',
			},
		])
	})

	test.each(['', '   '])('generates a title when the first-session title is blank (%j)', async (title) => {
		const actor = await setupActor()
		const result = await call(
			createTaskV2,
			{
				taskId: uuidv7(),
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Untitled session task',
				slug: 'untitled-session-task',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId, title },
			},
			{ context: actor.context },
		)

		expect(scheduledTitleGenerations).toEqual([
			{
				sessionId: result.sessionId,
				organizationId: actor.organizationId,
				userId: actor.userId,
				prompt: firstSession.text,
				ticketId: null,
				taskName: 'Untitled session task',
			},
		])
	})

	test.each([
		{ title: 'Keep this title', text: firstSession.text },
		{ title: null, text: '   ' },
	])('skips title generation with an explicit title or empty prompt (%j)', async ({ title, text }) => {
		const actor = await setupActor()
		const result = await call(
			createTaskV2,
			{
				taskId: uuidv7(),
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Preserved session task',
				slug: 'preserved-session-task',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId, title, text },
			},
			{ context: actor.context },
		)

		const [session] = await db.select().from(sessions).where(eq(sessions.id, result.sessionId))
		expect(session?.title).toBe(title)
		expect(scheduledTitleGenerations).toEqual([])
	})

	test.each([
		['How does the launcher work?', [{ name: 'rpi:research', title: 'research' }]],
		["Let's make a plan for the launcher", [{ name: 'rpi:design', title: 'design' }]],
		['implement the launcher', [{ name: 'rpi:implementation', title: 'implementation' }]],
		['Unclear request', []],
	])('persists classification labels for a freeform prompt: %s', async (text, labels) => {
		const actor = await setupActor()
		const result = await call(
			createTaskV2,
			{
				taskId: uuidv7(),
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Classified task',
				slug: 'classified-task',
				repositories: [repository],
				firstSession: { ...firstSession, text, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		const [session] = await db.select().from(sessions).where(eq(sessions.id, result.sessionId))
		expect(session?.labels).toEqual(labels)
	})

	test.each([
		{ project: 'default' as const, vmScope: undefined, expected: null },
		{ project: 'docker' as const, vmScope: 'shared' as const, expected: 'docker' },
		{ project: 'vm' as const, vmScope: undefined, expected: 'vm-task' },
		{ project: 'vm' as const, vmScope: 'shared' as const, expected: 'vm-shared' },
	])(
		"fixes the task's sandbox from the project's $project sandbox (vm scope $vmScope)",
		async ({ project, vmScope, expected }) => {
			const actor = await setupActor()
			await db.update(projects).set({ sandbox: project }).where(eq(projects.id, actor.projectId))
			const taskId = uuidv7()
			await call(
				createTaskV2,
				{
					taskId,
					workspaceId: uuidv7(),
					projectId: actor.projectId,
					name: 'Sandboxed task',
					slug: `sandboxed-${taskId.slice(-6)}`,
					repositories: [repository],
					vmScope,
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			)
			const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
			expect(task).toMatchObject({ sandbox: expected, vm_cpus: null, vm_memory_gib: null })
		},
	)

	test.each([
		{ project: 'vm' as const, scope: 'shared' as const },
		{ project: 'docker' as const, scope: 'task' as const },
		{ project: 'default' as const, scope: 'task' as const },
	])('rejects resource overrides for a $project sandbox with scope $scope', async ({ project, scope }) => {
		const actor = await setupActor()
		await db.update(projects).set({ sandbox: project }).where(eq(projects.id, actor.projectId))
		const taskId = uuidv7()
		await expect(
			call(
				createTaskV2,
				{
					taskId,
					workspaceId: uuidv7(),
					projectId: actor.projectId,
					name: 'Invalid VM size',
					slug: 'invalid-vm-size',
					repositories: [repository],
					vmScope: scope,
					vmMemoryGiB: 16,
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			),
		).rejects.toMatchObject({ code: 'UNSUPPORTED_RECIPE' })
		expect(await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId))).toHaveLength(0)
	})

	test('queues the first session on an owned host that is offline', async () => {
		const actor = await setupActor()
		await db
			.update(onlineHosts)
			.set({ status: 'offline', last_seen: BigInt(Date.now() - 600_000) })
			.where(eq(onlineHosts.host_id, actor.hostId))
		const taskId = uuidv7()

		const result = await call(
			createTaskV2,
			{
				taskId,
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Offline host task',
				slug: 'offline-host-task',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		expect(result.result).toBe('created')
		const sessionRows = await db.select().from(sessions).where(eq(sessions.task_id, taskId))
		expect(sessionRows).toEqual([expect.objectContaining({ status: 'ready_for_launch', host_id: actor.hostId })])
	})

	test('promotes an owned draft into a complete project-backed task', async () => {
		const actor = await setupActor()
		await db.update(projects).set({ sandbox: 'vm' }).where(eq(projects.id, actor.projectId))
		const taskId = uuidv7()
		await db.insert(tasks).values({
			id: taskId,
			organization_id: actor.organizationId,
			name: 'Saved draft',
			slug: 'saved-draft',
			created_by: actor.userId,
			resource_owner_user_id: actor.userId,
			is_draft: true,
		})

		const result = await call(
			createTaskV2,
			{
				taskId,
				workspaceId: taskId,
				projectId: actor.projectId,
				name: 'Launched draft',
				vmCpus: 8,
				vmMemoryGiB: 16,
				slug: 'launched-draft',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		expect(result.result).toBe('created')
		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task).toMatchObject({
			id: taskId,
			project_id: actor.projectId,
			workspace_id: taskId,
			name: 'Launched draft',
			sandbox: 'vm-task',
			vm_cpus: 8,
			vm_memory_gib: 16,
			slug: 'launched-draft',
			default_working_directory: '~/.devflow/workspaces/launched-draft',
			is_draft: false,
		})

		const locationRows = await db
			.select()
			.from(workspaceLocationsForUserForHost)
			.where(eq(workspaceLocationsForUserForHost.workspace_id, taskId))
		expect(locationRows).toHaveLength(1)

		const statusRows = await db
			.select()
			.from(workspaceRepositoryStatusForUserForHost)
			.where(eq(workspaceRepositoryStatusForUserForHost.workspace_id, taskId))
		expect(statusRows).toHaveLength(1)
		expect(statusRows[0]!.status).toBe('setup_requested')

		const sessionRows = await db.select().from(sessions).where(eq(sessions.task_id, taskId))
		expect(sessionRows).toHaveLength(1)
		expect(sessionRows[0]).toMatchObject({
			status: 'ready_for_launch',
			working_directory: '~/.devflow/workspaces/launched-draft',
			labels: [{ name: 'rpi:implementation', title: 'implementation' }],
		})

		const [launch] = await db.select().from(taskLaunches).where(eq(taskLaunches.task_id, taskId))
		expect(launch!.first_session_id).toBe(sessionRows[0]!.id)
		expect(scheduledTitleGenerations).toEqual([
			{
				sessionId: result.sessionId,
				organizationId: actor.organizationId,
				userId: actor.userId,
				prompt: firstSession.text,
				ticketId: null,
				taskName: 'Launched draft',
			},
		])
	})

	test.each([
		['todo', 'todo'],
		[undefined, 'in_progress'],
	] as const)('creates the task in board status %s (stored as %s)', async (status, stored) => {
		const actor = await setupActor()
		const taskId = uuidv7()
		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Board task',
				slug: 'board-task',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
				...(status ? { status } : {}),
			},
			{ context: actor.context },
		)

		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task!.status).toBe(stored)
	})

	test.each([
		[undefined, 'on_hold'],
		['todo', 'todo'],
	] as const)('promotes a draft in board status on_hold with status %s to %s', async (status, stored) => {
		const actor = await setupActor()
		const taskId = uuidv7()
		await db.insert(tasks).values({
			id: taskId,
			organization_id: actor.organizationId,
			name: 'Saved draft',
			slug: 'saved-draft',
			created_by: actor.userId,
			resource_owner_user_id: actor.userId,
			is_draft: true,
			status: 'on_hold',
		})

		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: taskId,
				projectId: actor.projectId,
				name: 'Launched draft',
				slug: 'launched-draft',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
				...(status ? { status } : {}),
			},
			{ context: actor.context },
		)

		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task).toMatchObject({ is_draft: false, status: stored })
	})

	test.each([false, true])('starts a saved board draft in place (durable worker %s)', async (durableWorker) => {
		const actor = await setupActor()
		await db.update(projects).set({ sandbox: 'vm' }).where(eq(projects.id, actor.projectId))
		const taskId = uuidv7()
		const draft = boardDraft(actor, taskId, durableWorker)
		const saved = await call(saveTaskDraft, draft, { context: actor.context })
		if (saved.result !== 'saved') throw new Error('Expected the draft to save')
		expect(saved.task.draft_launch).toMatchObject({ version: 2, vmMemoryGiB: 24 })
		expect(saved.task.worker_state).toBe(durableWorker ? 'draft' : null)
		expect(saved.task.project_id).toBe(durableWorker ? actor.projectId : null)
		if (durableWorker) {
			const collaborator = await setupCollaborator(actor)
			expect(
				await call(saveTaskDraft, { ...draft, id: uuidv7() }, { context: collaborator.context }),
			).toMatchObject({
				result: 'saved',
				task: { worker_state: 'draft', resource_owner_user_id: collaborator.userId },
			})
			await db.update(projects).set({ private: true }).where(eq(projects.id, actor.projectId))
			await expect(
				call(saveTaskDraft, { ...draft, id: uuidv7() }, { context: collaborator.context }),
			).rejects.toMatchObject({ code: 'NOT_FOUND' })
			expect(
				await call(saveTaskDraft, { ...draft, durableWorker: false }, { context: actor.context }),
			).toMatchObject({ result: 'draft-id-unavailable' })
			await expect(
				call(
					saveTaskDraft,
					{
						...draft,
						draftLaunch: { ...draft.draftLaunch, target: { kind: 'directory', path: '/tmp/project' } },
					},
					{ context: actor.context },
				),
			).rejects.toThrow()
		}
		const draftedAt = saved.task.drafted_at
		expect(draftedAt).not.toBeNull()
		// Nothing for the daemon to launch until Start.
		expect(await db.select().from(sessions).where(eq(sessions.task_id, taskId))).toEqual([])

		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: taskId,
				projectId: actor.projectId,
				name: 'Board draft',
				slug: 'board-draft',
				vmMemoryGiB: 24,
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task).toMatchObject({
			is_draft: false,
			status: 'todo',
			draft_launch: null,
			drafted_at: draftedAt,
			vm_cpus: null,
			vm_memory_gib: 24,
		})
		const linked = await db.select().from(sessions).where(eq(sessions.task_id, taskId))
		expect(linked).toHaveLength(1)
		expect(task?.worker_session_id).toBe(durableWorker ? linked[0]?.id : null)
		expect(task?.worker_state).toBe(durableWorker ? 'running' : null)
		if (!durableWorker) return
		const sessionId = linked[0]!.id
		const state = async () => (await db.select().from(sessions).where(eq(sessions.id, sessionId)))[0]
		const control = (action: 'pause' | 'resume' | 'kill') =>
			call(controlWorkerProcedure, { taskId, action }, { context: actor.context })
		const other = await setupCollaborator(actor)
		await expect(
			call(controlWorkerProcedure, { taskId, action: 'kill' }, { context: other.context }),
		).rejects.toMatchObject({ code: 'NOT_FOUND' })
		await control('pause')
		expect(await state()).toMatchObject({ status: 'interrupted' })
		expect(await recoverLostWorker(db, taskId, 'recover')).toBe('inactive')
		await control('resume')
		expect(await state()).toMatchObject({ status: 'ready_for_launch', prompt: firstSession.text })

		await db
			.update(sessions)
			.set({ status: 'running', coding_agent_session_id: 'native-conversation' })
			.where(eq(sessions.id, sessionId))
		await control('pause')
		expect(await state()).toMatchObject({ status: 'interrupt_requested' })
		await expect(control('resume')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
		const headers = new Headers()
		const currentRun = async () => {
			const run = (await state())?.worker_run_id
			if (run) headers.set('x-devflow-worker-run', run)
		}
		await currentRun()
		const daemon = {
			context: {
				...createMockDaemonContext({
					auth: createMockDaemonAuth({
						organizationId: actor.organizationId,
						userId: actor.userId,
						hostId: actor.hostId,
					}),
					services,
				}),
				headers,
			},
		}
		await expect(call(updateSessionProcedure, { sessionId, status: 'running' }, daemon)).rejects.toMatchObject({
			code: 'CONFLICT',
		})
		expect(await state()).toMatchObject({ status: 'interrupt_requested' })
		await call(updateSessionProcedure, { sessionId, status: 'interrupted' }, daemon)
		const toolCallId = uuidv7()
		const output = 'first\u0000line\nsecond line\n'
		const toolCall = {
			sessionId,
			codingAgentSessionId: 'native-conversation',
			eventId: uuidv7(),
			eventType: 'tool_call' as const,
			role: 'assistant' as const,
			toolName: 'Bash',
			toolCallId,
			toolInputJson: { command: 'git status --short' },
		}
		const toolResult = {
			sessionId,
			codingAgentSessionId: 'native-conversation',
			eventId: uuidv7(),
			eventType: 'tool_result' as const,
			role: 'user' as const,
			toolResultForId: toolCallId,
			toolResultContent: output,
			toolResultDetails: {
				status: 'completed',
				exitCode: 0,
				outputRange: [0, output.length] as [number, number],
			},
		}
		setWorkerJournalRuntime(undefined)
		try {
			await call(createEventProcedure, toolCall, daemon)
			await call(createEventProcedure, toolResult, daemon)
			await call(createEventProcedure, toolResult, daemon)
		} finally {
			setWorkerJournalRuntime(journal)
		}
		expect((await journal.readJournal(taskId)).some(({ event }) => event.eventId === toolResult.eventId)).toBe(
			false,
		)
		await flushPendingWorkerJournals(db)
		const journalRows = await journal.readJournal(taskId)
		expect(journalRows.map(({ event }) => event.eventType)).toEqual(['message', 'tool_call', 'tool_result'])
		expect(journalRows[2]?.event).toMatchObject({
			...toolResult,
			toolResultDetails: { status: 'completed', exitCode: 0, output },
		})
		await Promise.all([control('resume'), control('resume')])
		await expect(
			call(
				updateSessionProcedure,
				{ sessionId, status: 'ready_for_input', codingAgentSessionId: 'obsolete-thread' },
				daemon,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' })
		expect(await state()).toMatchObject({
			status: 'resuming',
			coding_agent_session_id: 'native-conversation',
			num_events: 4,
			prompt: firstSession.text,
			worker_recovery_run_id: (await state())?.worker_run_id,
		})
		await db.update(sessions).set({ status: 'lost' }).where(eq(sessions.id, sessionId))
		expect(await recoverLostWorker(db, taskId, 'cooldown')).toBe('watching')
		await db.update(onlineHosts).set({ status: 'offline' }).where(eq(onlineHosts.host_id, actor.hostId))
		expect(await recoverLostWorker(db, taskId, 'recover')).toBe('watching')
		expect(await state()).toMatchObject({ status: 'lost' })
		await db.update(onlineHosts).set({ status: 'online' }).where(eq(onlineHosts.host_id, actor.hostId))
		await db.update(projects).set({ archived: true }).where(eq(projects.id, actor.projectId))
		expect(await recoverLostWorker(db, taskId, 'recover')).toBe('inactive')
		await db.update(projects).set({ archived: false }).where(eq(projects.id, actor.projectId))
		const receipts = [uuidv7(), uuidv7()]
		const outcomes = await Promise.all(receipts.map((id) => recoverLostWorker(db, taskId, 'recover', id)))
		expect([...outcomes].sort()).toEqual(['recovered', 'watching'])
		expect(
			await db.select().from(conversationEvents).where(eq(conversationEvents.session_id, sessionId)),
		).toHaveLength(5)
		await db.update(sessions).set({ status: 'lost' }).where(eq(sessions.id, sessionId))
		await db.update(projects).set({ archived: true }).where(eq(projects.id, actor.projectId))
		expect(await recoverLostWorker(db, taskId, 'recover', receipts[outcomes.indexOf('recovered')])).toBe(
			'recovered',
		)
		expect(await state()).toMatchObject({ status: 'lost' })
		await db.update(projects).set({ archived: false }).where(eq(projects.id, actor.projectId))
		expect(await recoverLostWorker(db, taskId, 'exhausted')).toBe('inactive')
		expect(await state()).toMatchObject({ status: 'failed' })
		await control('resume')
		expect(await state()).toMatchObject({ status: 'resuming', coding_agent_session_id: 'native-conversation' })
		await currentRun()
		for (const terminal of ['ready_for_input', 'failed', 'interrupted'] as const) {
			await db.update(sessions).set({ status: terminal }).where(eq(sessions.id, sessionId))
			await expect(call(updateSessionProcedure, { sessionId, status: 'running' }, daemon)).rejects.toMatchObject({
				code: 'CONFLICT',
			})
			const late = terminal === 'ready_for_input' ? 'failed' : 'ready_for_input'
			await expect(call(updateSessionProcedure, { sessionId, status: late }, daemon)).rejects.toMatchObject({
				code: 'CONFLICT',
			})
			// A result arriving after completion remains inspectable without reopening the run.
			const eventId = uuidv7()
			expect(await call(createEventProcedure, { ...toolResult, eventId }, daemon)).toMatchObject({ eventId })
			expect(await state()).toMatchObject({ status: terminal })
		}
		await control('kill')
		await currentRun()
		await call(updateSessionProcedure, { sessionId, status: 'ready_for_input' }, daemon)
		expect(await state()).toMatchObject({ status: 'interrupted' })
		await expect(control('resume')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
		expect(await recoverLostWorker(db, taskId, 'recover')).toBe('inactive')
		expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.worker_state).toBe('killed')
	})

	test('keeps the draft unchanged when project workspace creation fails', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		await db.insert(tasks).values({
			id: taskId,
			organization_id: actor.organizationId,
			name: 'Saved draft',
			slug: 'saved-draft',
			created_by: actor.userId,
			resource_owner_user_id: actor.userId,
			is_draft: true,
		})
		const [draftBeforeLaunch] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		await db
			.delete(repositoryLocationsForUserForHost)
			.where(eq(repositoryLocationsForUserForHost.organization_id, actor.organizationId))

		await expect(
			call(
				createTaskV2,
				{
					taskId,
					workspaceId: taskId,
					projectId: actor.projectId,
					name: 'Launched draft',
					slug: 'launched-draft',
					repositories: [repository],
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			),
		).rejects.toMatchObject({ code: 'REPOSITORY_SOURCES_REQUIRED' })

		const [draftAfterLaunch] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(draftAfterLaunch).toEqual(draftBeforeLaunch)
		const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, taskId))
		expect(workspace).toBeUndefined()
		const sessionRows = await db.select().from(sessions).where(eq(sessions.task_id, taskId))
		expect(sessionRows).toHaveLength(0)
		expect(scheduledTitleGenerations).toEqual([])
	})

	test('racing a draft save and two worker launches creates one workspace and returns its stored session', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		const input = {
			taskId,
			projectId: actor.projectId,
			name: 'Concurrent worker',
			slug: 'concurrent-worker',
			durableWorker: true,
			repositories: [repository],
			firstSession: { ...firstSession, hostId: actor.hostId, intent: 'unknown' as const },
		}
		const create = () =>
			call(createTaskV2, { ...input, workspaceId: uuidv7(), sessionId: uuidv7() }, { context: actor.context })
		const [saved, first, second] = await Promise.all([
			call(saveTaskDraft, boardDraft(actor, taskId, false), { context: actor.context }),
			create(),
			create(),
		])
		expect(['saved', 'draft-id-unavailable']).toContain(saved.result)
		expect([first.result, second.result].sort()).toEqual(['already-exists', 'created'])
		expect(first.sessionId).toBe(second.sessionId)
		expect(first.workspaceId).toBe(second.workspaceId)
		expect(await db.select().from(tasks).where(eq(tasks.id, taskId))).toMatchObject([
			{ is_draft: false, worker_state: 'running', worker_session_id: first.sessionId },
		])
		expect(await db.select().from(workspaces).where(eq(workspaces.project_id, actor.projectId))).toHaveLength(1)
		expect(await db.select().from(sessions).where(eq(sessions.task_id, taskId))).toHaveLength(1)
		const unavailable = { code: 'PROJECT_NOT_FOUND' }
		await db.update(sessions).set({ archived: true }).where(eq(sessions.id, first.sessionId))
		await expect(create()).rejects.toMatchObject(unavailable)
		await db.update(sessions).set({ archived: false }).where(eq(sessions.id, first.sessionId))
		await db.update(workspaces).set({ archived: true }).where(eq(workspaces.id, first.workspaceId))
		await expect(create()).rejects.toMatchObject(unavailable)
		await db.update(workspaces).set({ archived: false }).where(eq(workspaces.id, first.workspaceId))
		await db.update(tasks).set({ archived: true }).where(eq(tasks.id, taskId))
		await expect(create()).rejects.toMatchObject(unavailable)
	})

	test('returns already-exists on replay with the same stable IDs', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		const workspaceId = uuidv7()
		const input = {
			taskId,
			workspaceId,
			projectId: actor.projectId,
			name: 'Replay task',
			slug: 'replay-task',
			repositories: [repository],
			firstSession: { ...firstSession, hostId: actor.hostId },
		}

		const first = await call(createTaskV2, input, { context: actor.context })
		expect(first.result).toBe('created')

		await expect(
			call(createTaskV2, { ...input, durableWorker: true }, { context: actor.context }),
		).rejects.toMatchObject({
			code: 'PROJECT_NOT_FOUND',
		})
		const second = await call(
			createTaskV2,
			{ ...input, firstSession: { ...input.firstSession, text: 'How does the launcher work?' } },
			{ context: actor.context },
		)
		expect(second.result).toBe('already-exists')
		expect(second.taskId).toBe(taskId)
		const [session] = await db.select().from(sessions).where(eq(sessions.id, first.sessionId))
		expect(session?.labels).toEqual([{ name: 'rpi:implementation', title: 'implementation' }])
		expect(scheduledTitleGenerations).toHaveLength(1)
		expect(scheduledTitleGenerations[0]?.sessionId).toBe(first.sessionId)
	})

	test('does not create placement setup when a replay changes workspace inputs', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		const workspaceId = uuidv7()
		const input = {
			taskId,
			workspaceId,
			projectId: actor.projectId,
			name: 'Replay task',
			slug: 'replay-task',
			repositories: [repository],
			firstSession: { ...firstSession, hostId: actor.hostId },
		}

		const first = await call(createTaskV2, input, { context: actor.context })
		expect(first.result).toBe('created')

		const replayWorkspaceId = uuidv7()
		const replay = await call(
			createTaskV2,
			{ ...input, workspaceId: replayWorkspaceId, slug: 'different-replay-task' },
			{ context: actor.context },
		)
		expect(replay.result).toBe('already-exists')

		const replayLocations = await db
			.select()
			.from(workspaceLocationsForUserForHost)
			.where(eq(workspaceLocationsForUserForHost.workspace_id, replayWorkspaceId))
		const replayStatuses = await db
			.select()
			.from(workspaceRepositoryStatusForUserForHost)
			.where(eq(workspaceRepositoryStatusForUserForHost.workspace_id, replayWorkspaceId))
		expect(replayLocations).toHaveLength(0)
		expect(replayStatuses).toHaveLength(0)
	})

	test('requires repository sources and rolls back task placement creation', async () => {
		const actor = await setupActor()
		await db
			.delete(repositoryLocationsForUserForHost)
			.where(eq(repositoryLocationsForUserForHost.organization_id, actor.organizationId))
		const workspaceId = uuidv7()

		await expect(
			call(
				createTaskV2,
				{
					taskId: uuidv7(),
					workspaceId,
					projectId: actor.projectId,
					name: 'Managed task',
					slug: 'managed-task',
					repositories: [repository],
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			),
		).rejects.toMatchObject({
			code: 'REPOSITORY_SOURCES_REQUIRED',
			data: {
				projectId: actor.projectId,
				workspaceId,
				hostId: actor.hostId,
				missingRepositoryIdentities: [repository.repositoryIdentity],
			},
		})

		const [status] = await db
			.select()
			.from(workspaceRepositoryStatusForUserForHost)
			.where(eq(workspaceRepositoryStatusForUserForHost.workspace_id, workspaceId))
		const [location] = await db
			.select()
			.from(workspaceLocationsForUserForHost)
			.where(eq(workspaceLocationsForUserForHost.workspace_id, workspaceId))
		expect(status).toBeUndefined()
		expect(location).toBeUndefined()
	})

	test('rejects mixed projects when any repository source is unknown', async () => {
		const actor = await setupActor()
		const secondRepository = {
			...repository,
			remoteUrl: 'https://github.com/devflow/agentlayer.git',
			repositoryIdentity: 'github.com/devflow/agentlayer',
			branch: 'workspace-test-agentlayer',
			default: false as const,
		}
		await db
			.update(projects)
			.set({ repositories: [{ ...repository, default: true }, secondRepository] })
			.where(eq(projects.id, actor.projectId))
		const workspaceId = uuidv7()

		await expect(
			call(
				createTaskV2,
				{
					taskId: uuidv7(),
					workspaceId,
					projectId: actor.projectId,
					name: 'Partial mapping task',
					slug: 'partial-mapping-task',
					repositories: [repository, secondRepository],
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			),
		).rejects.toMatchObject({
			code: 'REPOSITORY_SOURCES_REQUIRED',
			data: { missingRepositoryIdentities: [secondRepository.repositoryIdentity] },
		})

		const statuses = await db
			.select()
			.from(workspaceRepositoryStatusForUserForHost)
			.where(eq(workspaceRepositoryStatusForUserForHost.workspace_id, workspaceId))
		expect(statuses).toEqual([])
	})

	test('rejects when projects v2 is disabled', async () => {
		const actor = await setupActor(false)
		await expect(
			call(
				createTaskV2,
				{
					taskId: uuidv7(),
					workspaceId: uuidv7(),
					projectId: actor.projectId,
					name: 'Should fail',
					slug: 'should-fail',
					repositories: [repository],
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			),
		).rejects.toThrow(ORPCError)
	})

	test('accepts branch publishing, copy globs, and setup commands from the project recipe', async () => {
		const configuredRepository = {
			...repository,
			autoPushBranch: true,
			copyGlobs: ['.env'],
			setupCommand: 'bun install',
		}
		const actor = await setupActor(true, configuredRepository)
		const result = await call(
			createTaskV2,
			{
				taskId: uuidv7(),
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Complete setup recipe task',
				slug: 'complete-setup-recipe-task',
				repositories: [configuredRepository],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)
		expect(result.result).toBe('created')
	})

	test('rejects when project does not exist', async () => {
		const actor = await setupActor()
		await expect(
			call(
				createTaskV2,
				{
					taskId: uuidv7(),
					workspaceId: uuidv7(),
					projectId: uuidv7(),
					name: 'Missing project',
					slug: 'missing-project',
					repositories: [repository],
					firstSession: { ...firstSession, hostId: actor.hostId },
				},
				{ context: actor.context },
			),
		).rejects.toThrow(ORPCError)
	})

	test('prevents non-owners from creating tasks from private projects', async () => {
		const owner = await setupActor()
		await db.update(projects).set({ private: true }).where(eq(projects.id, owner.projectId))
		const collaborator = await setupCollaborator(owner)

		await expect(
			call(
				createTaskV2,
				{
					taskId: uuidv7(),
					workspaceId: uuidv7(),
					projectId: owner.projectId,
					name: 'Private project task',
					slug: 'private-project-task',
					repositories: [repository],
					firstSession: { ...firstSession, hostId: collaborator.hostId },
				},
				{ context: collaborator.context },
			),
		).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' })
	})

	test('lets organization members create tasks from shared projects', async () => {
		const owner = await setupActor()
		const collaborator = await setupCollaborator(owner)
		const taskId = uuidv7()
		const workspaceId = uuidv7()

		const result = await call(
			createTaskV2,
			{
				taskId,
				workspaceId,
				projectId: owner.projectId,
				name: 'Shared project task',
				slug: 'shared-project-task',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: collaborator.hostId },
			},
			{ context: collaborator.context },
		)

		expect(result.result).toBe('created')
		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		expect(task).toMatchObject({
			project_id: owner.projectId,
			workspace_id: workspaceId,
			resource_owner_user_id: collaborator.userId,
		})
		expect(workspace).toMatchObject({
			project_id: owner.projectId,
			resource_owner_user_id: collaborator.userId,
		})
	})

	test('persists workflow, ticket, task content, and attachment metadata', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'Metadata task',
				slug: 'metadata-task',
				repositories: [repository],
				taskContent: 'Do the thing\n\n@.devflow/tasks/metadata-task/spec.md',
				ticketDescription: 'Do the thing',
				ticketId: 'ENG-1',
				workflowType: 'prd_tdd',
				autoAdvanceQuestionsToResearch: true,
				attachments: [
					{
						fileName: 'spec.md',
						contentType: 'text/markdown',
						fileSizeBytes: 12,
						contentHash: 'a'.repeat(64),
					},
				],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task!.slug).toBe('metadata-task')
		expect(task!.workflow_type).toBe('prd_tdd')
		expect(task!.worktree_timing).toBe('now')
		expect(task!.ticket_provider).toBeNull()
		expect(task!.ticket_id).toBe('ENG-1')
		expect(task!.ticket_description).toBe('Do the thing')
		expect(task!.auto_advance_questions_to_research).toBe(true)
		expect(task!.auto_advance_research_to_design).toBe(false)
		const [session] = await db.select().from(sessions).where(eq(sessions.task_id, taskId))
		expect(session?.labels).toEqual([])

		const artifactRows = await db.select().from(artifacts).where(eq(artifacts.task_id, taskId))
		const byName = new Map(artifactRows.map((row) => [row.file_name, row]))
		expect(byName.get('task.md')?.content).toContain('Do the thing')
		expect(byName.get('task.md')?.content).toContain('See [ENG-1](./ENG-1.md).')
		expect(byName.get('ENG-1.md')?.content).toContain('Description for ENG-1')
		expect(byName.get('ENG-1.md')?.storage_type).toBe('postgres')
		expect(byName.get('spec.md')?.storage_type).toBe('s3')
		expect(byName.get('spec.md')?.s3_key).toBe(`${actor.organizationId}/${taskId}/spec.md`)
	})

	test('prefers the launcher intent over classification, and leaves an unclassifiable prompt unlabeled', async () => {
		const actor = await setupActor()
		const labeledId = uuidv7()
		const unlabeledId = uuidv7()
		for (const [taskId, intent, text] of [
			[labeledId, 'implementation', 'How does the launcher work?'],
			[unlabeledId, undefined, 'Unclear request'],
		] as const) {
			await call(
				createTaskV2,
				{
					taskId,
					workspaceId: uuidv7(),
					projectId: actor.projectId,
					name: `Intent task ${taskId.slice(-4)}`,
					slug: `intent-task-${taskId.slice(-4)}`,
					repositories: [repository],
					firstSession: { ...firstSession, hostId: actor.hostId, intent, text },
				},
				{ context: actor.context },
			)
		}

		const [labeled] = await db.select().from(sessions).where(eq(sessions.task_id, labeledId))
		const [unlabeled] = await db.select().from(sessions).where(eq(sessions.task_id, unlabeledId))
		expect(labeled!.labels).toEqual([{ name: 'rpi:implementation', title: 'implementation' }])
		expect(unlabeled!.labels).toEqual([])
	})

	test('creates task without ticket artifact when no provider is set', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'No ticket task',
				slug: 'no-ticket-task',
				repositories: [repository],
				taskContent: 'Just do the thing',
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		const artifactRows = await db.select().from(artifacts).where(eq(artifacts.task_id, taskId))
		const byName = new Map(artifactRows.map((row) => [row.file_name, row]))
		expect(byName.get('task.md')?.content).toBe('Just do the thing')
		expect(artifactRows).toHaveLength(1)
	})

	test('V2 task leaves legacy workspace columns null', async () => {
		const actor = await setupActor()
		const taskId = uuidv7()
		await call(
			createTaskV2,
			{
				taskId,
				workspaceId: uuidv7(),
				projectId: actor.projectId,
				name: 'No legacy setup',
				slug: 'no-legacy-setup',
				repositories: [repository],
				firstSession: { ...firstSession, hostId: actor.hostId },
			},
			{ context: actor.context },
		)

		const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
		expect(task!.workspace_spec).toBeNull()
		expect(task!.workspace_state).toBeNull()
	})
})
