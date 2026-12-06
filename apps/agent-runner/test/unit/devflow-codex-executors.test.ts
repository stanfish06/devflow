import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { Effect } from 'effect'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createInterruptState } from '@/agents/shared/interrupt-state.service'
import type { SessionContext } from '@/agents/shared/run-session'
import {
	closeCodexAppServer,
	codexEnvironment,
	executeCodelayerSlot,
	failUnsupportedAgent,
	isCodexAppServerSession,
	startAppServer,
	startVmAppServer,
	UNSUPPORTED_AGENT_MESSAGE,
} from '@/devflow/codex-app-server'
import { type VmLease, vmManager } from '@/devflow/vm-sandbox'
import { BrowserService } from '@/effects/services/browser/browser.service'
import { GithubCredentials } from '@/effects/services/github-credentials/github-credentials.service'
import { workerRunContext } from '@/orpc/worker-run'

import { makeFakeBrowserService } from '../mocks/browser.mock'

afterEach(async () => {
	await Promise.all(['session', 'receiver', 'browser-session'].map(closeCodexAppServer))
})

/** Only `session.id`, `session.provider` and `orpc.sessions.update` are read on the fail-fast path. */
function contextFor(provider: string | null) {
	const update = vi.fn(async () => ({}))
	const ctx = {
		session: { id: 'session-1', provider },
		services: { orpc: { sessions: { update } } },
	} as unknown as SessionContext
	return { ctx, update }
}

describe('devflow agent executors', () => {
	test('only Codex sessions run on the app-server', () => {
		expect(isCodexAppServerSession({ provider: 'codex' })).toBe(true)
		expect(isCodexAppServerSession({ provider: 'xai' })).toBe(false)
		expect(isCodexAppServerSession({ provider: null })).toBe(false)
	})

	test('a CodeLayer session with another provider fails without starting an agent', async () => {
		const { ctx, update } = contextFor('xai')
		await executeCodelayerSlot(ctx)
		expect(update).toHaveBeenCalledExactlyOnceWith({
			sessionId: 'session-1',
			status: 'failed',
			errorMessage: UNSUPPORTED_AGENT_MESSAGE,
		})
	})

	test('a Fold session fails with the same message', async () => {
		const { ctx, update } = contextFor(null)
		await failUnsupportedAgent(ctx)
		expect(update).toHaveBeenCalledExactlyOnceWith({
			sessionId: 'session-1',
			status: 'failed',
			errorMessage: 'devflow runs Claude Code and Codex (codex app-server) only',
		})
	})

	test('a Codex run with a GitHub account gets the credential pointers and no host token or identity', () => {
		const githubEnv = { GH_CONFIG_DIR: '/run/s/github/gh', GIT_CONFIG_GLOBAL: '/run/s/github/gitconfig' }
		const host = { PATH: '/bin', CODEX_HOME: '/home/me/.codex', GH_TOKEN: 'host', GIT_AUTHOR_EMAIL: 'me@x' }
		expect(codexEnvironment(githubEnv, host)).toEqual({ PATH: '/bin', CODEX_HOME: '/home/me/.codex', ...githubEnv })
		expect(codexEnvironment(null, host)).toEqual(host)
	})
})

test('guest app-servers keep a private SQLite directory per mounted Codex profile', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-storage-'))
	const guestHome = join(dir, 'guest home')
	const output = join(dir, 'launch.json')
	writeFileSync(
		join(dir, 'codex'),
		`#!/usr/bin/env node
require('node:fs').writeFileSync('launch.json', JSON.stringify({
  profile: process.env.CODEX_HOME, sqlite: process.env.CODEX_SQLITE_HOME, args: process.argv.slice(2)
}))
`,
		{ mode: 0o700 },
	)
	const lease: VmLease = {
		name: 'test',
		uncovered: () => [],
		terminalCommand: () => {
			throw new Error('not a terminal')
		},
		release: () => {},
		run: ({ cwd, command, env }) => ({
			child: spawn(command[0]!, command.slice(1), {
				cwd,
				env: { ...env, HOME: guestHome, PATH: dir + delimiter + process.env.PATH },
			}),
			stop: () => {},
		}),
	}
	const launch = async (profile: string) => {
		vi.stubEnv('CODEX_HOME', join(dir, profile))
		vi.stubEnv('CODEX_SQLITE_HOME', join(dir, profile, 'host-state'))
		mkdirSync(join(dir, profile), { recursive: true })
		const child = startVmAppServer(lease, dir, null)
		expect((await once(child, 'close'))[0]).toBe(0)
		const result: { profile: string; sqlite: string; args: string[] } = JSON.parse(readFileSync(output, 'utf8'))
		expect(result.profile).toBe(join(dir, profile))
		expect(result.sqlite.startsWith(guestHome + '/')).toBe(true)
		expect(statSync(result.sqlite).mode & 0o777).toBe(0o700)
		expect(result.args).toEqual([
			'-c',
			'sqlite_home=' + result.sqlite,
			'-c',
			'log_dir=' + result.sqlite + '/logs',
			'app-server',
		])
		return result.sqlite
	}
	try {
		const first = await launch('mounted profile')
		expect(await launch('mounted profile')).toBe(first)
		expect(await launch('another profile')).not.toBe(first)
	} finally {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
})

function installTestAppServer(dir: string, options: { resumeError?: string; shellCommand?: string } = {}) {
	// Record the JSON-RPC requests and echo the user input as an assistant reply.
	writeFileSync(
		join(dir, 'codex'),
		`#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
	const { id, method, params } = JSON.parse(line)
	if (id === undefined) return
	require('node:fs').appendFileSync('requests.jsonl', JSON.stringify({ pid: process.pid, method, params }) + '\\n')
	const send = (message) => console.log(JSON.stringify(message))
	if (method === 'thread/resume' && ${JSON.stringify(options.resumeError ?? '')}) {
		send({ id, error: { code: -32600, message: ${JSON.stringify(options.resumeError ?? '')} } })
	} else if (method === 'turn/start') {
		send({ id, result: { turn: { id: 'turn' } } })
		const command = ${JSON.stringify(options.shellCommand ?? '')}
		if (command) {
			const item = { id: 'shell-1', type: 'commandExecution', command, cwd: process.cwd() }
			send({ method: 'item/started', params: { item } })
			const result = require('node:child_process').spawnSync('bash', ['-c', command], { encoding: 'utf8' })
			send({ method: 'item/completed', params: { item: { ...item, status: result.status ? 'failed' : 'completed', exitCode: result.status, aggregatedOutput: result.stdout + result.stderr } } })
			send({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
			return
		}
		send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: params.input.at(-1).text } } })
		send({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
	} else {
		send({ id, result: { thread: { id: 'thread' } } })
	}
})
`,
		{ mode: 0o700 },
	)

	vi.stubEnv('PATH', dir + delimiter + process.env.PATH)
	vi.stubEnv('DEVFLOW_AGENT_SANDBOX', 'none')
	vi.stubEnv('DEVFLOW_DAEMON_FORCE_LOCAL_PLUGIN', 'true')
}

describe('Codex conversation events', () => {
	test.each([
		{ error: 'no rollout found for thread id missing', worker: true, restores: true },
		{ error: 'no rollout found for thread id missing', worker: false, restores: false },
		{ error: 'authentication failed', worker: true, restores: false },
		{
			error: 'no rollout found for thread id missing',
			worker: false,
			generation: crypto.randomUUID(),
			restores: true,
		},
		{ error: 'no rollout found for thread id missing', worker: true, paused: true, restores: false },
	])(
		'resumes worker $worker after "$error" only when a journal is available',
		async ({ error, worker, restores, generation, paused }) => {
			const dir = mkdtempSync(join(tmpdir(), 'devflow-worker-command-'))
			try {
				const command = 'printf hello; printf warning >&2; exit 4'
				installTestAppServer(dir, { resumeError: error, shellCommand: command })
				const create = vi.fn(async (_input: { eventType: string }) => ({}))
				const prompt = 'resume'
				const savedPrompt = 'Original assignment and journaled results from the authenticated API'
				const interruptState = await createInterruptState()
				const recoveryContext = vi.fn(async () => {
					if (paused) await Effect.runPromise(interruptState.markInterrupted(null))
					return { prompt: savedPrompt }
				})
				const task = { id: 'task', sandbox: 'none', worker_session_id: worker ? 'session' : null }
				const update = vi.fn()
				const ctx = {
					session: {
						id: 'session',
						provider: 'codex',
						task_id: 'task',
						worker_run_id: generation,
						working_directory: dir,
						coding_agent_session_id: 'missing',
						prompt,
					},
					interruptState,
					services: {
						shutdown: { isDaemonShuttingDown: () => false },
						daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
						orpc: {
							workers: { recoveryContext },
							sessions: {
								update,
								workflowSkill: async () => ({ skill: null, conversation: [] }),
								events: { create },
							},
						},
						collections: {
							tasks: { get: () => task },
							sessions: { subscribeChanges: () => ({ unsubscribe() {} }) },
						},
						syncService: { ensureTaskSync: async () => null },
					},
				} as unknown as SessionContext
				const run = executeCodelayerSlot(ctx, 'session')
				if (restores || paused) await run
				else await expect(run).rejects.toThrow(error)
				const requests = readJsonLines(join(dir, 'requests.jsonl'))
				expect(requests.filter((rpc) => rpc.method === 'thread/start')).toHaveLength(restores ? 1 : 0)
				expect(requests.filter((rpc) => rpc.method === 'turn/start')).toHaveLength(restores ? 1 : 0)
				expect(recoveryContext).toHaveBeenCalledTimes(restores || paused ? 1 : 0)
				if (paused) expect(update).toHaveBeenCalledWith({ sessionId: 'session', status: 'interrupted' })
				if (generation)
					expect(requests.find((r) => r.method === 'thread/start').params.dynamicTools).toEqual(
						expect.arrayContaining([expect.objectContaining({ name: 'devflow_inspect_worker' })]),
					)
				if (restores) {
					expect(update).toHaveBeenCalledWith({ sessionId: 'session', codingAgentSessionId: 'thread' })
					expect(requests.find((rpc) => rpc.method === 'turn/start').params.input.at(-1).text).toBe(
						savedPrompt,
					)
					expect(create.mock.calls.map(([event]) => event)).toMatchObject([
						{
							eventId: expect.any(String),
							eventType: 'tool_call',
							toolCallId: 'shell-1',
							toolInputJson: { command, cwd: dir },
						},
						{
							eventId: expect.any(String),
							eventType: 'tool_result',
							toolResultForId: 'shell-1',
							toolResultContent: 'hellowarning\n[exit code 4]',
							toolResultDetails: { status: 'failed', exitCode: 4, outputRange: [0, 12] },
						},
					])
				}
			} finally {
				await closeCodexAppServer('session')
				vi.unstubAllEnvs()
				rmSync(dir, { recursive: true, force: true })
			}
		},
	)

	test('a native Bash side effect can precede a lost item-start notification write', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'devflow-worker-unobserved-'))
		try {
			installTestAppServer(dir, { shellCommand: 'printf completed > native-effect' })
			const create = vi.fn().mockRejectedValue(new Error('journal connection lost'))
			const task = { id: 'task', sandbox: 'none', worker_session_id: 'session' }
			const ctx = {
				session: { id: 'session', task_id: task.id, provider: 'codex', working_directory: dir, prompt: 'run' },
				interruptState: await createInterruptState(),
				services: {
					daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
					orpc: { sessions: { update: vi.fn(), events: { create } } },
					collections: {
						tasks: { get: () => task },
						sessions: { subscribeChanges: () => ({ unsubscribe() {} }) },
					},
					syncService: { ensureTaskSync: async () => null },
				},
			} as unknown as SessionContext
			await expect(executeCodelayerSlot(ctx)).rejects.toThrow('journal connection lost')
			expect(readFileSync(join(dir, 'native-effect'), 'utf8')).toBe('completed')
		} finally {
			await closeCodexAppServer('session')
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test.each([
		{ thread: null, sandbox: 'none', status: 'launching' },
		{ thread: 'existing-thread', sandbox: 'none', status: 'running' },
		{ thread: null, sandbox: 'vm', status: 'ready_for_launch' },
		{ thread: null, sandbox: 'vm', status: 'waiting_for_workspace' },
		{ thread: 'existing-thread', sandbox: 'vm', status: 'running' },
		{ thread: 'existing-thread', sandbox: 'vm', status: 'resuming' },
		{ thread: 'existing-thread', sandbox: 'vm', status: 'interrupt_requested' },
	])('delivers a turn once for thread $thread on $sandbox in $status', async ({ thread, sandbox, status }) => {
		const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-turn-'))
		const release = vi.fn()
		const run = vi.fn(() => ({ child: startAppServer(dir), stop: vi.fn() }))
		const acquire = vi
			.spyOn(vmManager, 'acquire')
			.mockResolvedValue({ name: 'test', uncovered: () => [], run, release, terminalCommand: vi.fn() })
		try {
			installTestAppServer(dir)
			vi.stubEnv('DEVFLOW_AGENT_SANDBOX', sandbox)
			const create = vi.fn(async () => ({}))
			const prompt = 'a prompt already recorded by the API'
			const ctx = {
				session: {
					id: 'session',
					provider: 'codex',
					working_directory: dir,
					coding_agent_session_id: thread,
					prompt,
				},
				interruptState: {
					wasInterrupted: Effect.succeed(false),
					get: Effect.succeed({ wasInterrupted: false }),
				},
				services: {
					daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
					orpc: {
						sessions: {
							update: vi.fn(),
							workflowSkill: vi.fn(async () => ({ skill: null, conversation: [] })),
							events: { create },
						},
					},
					collections: {
						sessions: { get: () => ({ status }), subscribeChanges: () => ({ unsubscribe: vi.fn() }) },
					},
				},
			} as unknown as SessionContext
			const turn = executeCodelayerSlot(ctx, thread ? 'session' : undefined)
			if (status === 'interrupt_requested') {
				await expect(turn).rejects.toThrow('session stopped')
				expect(run).not.toHaveBeenCalled()
				expect(release).toHaveBeenCalledOnce()
				return
			}
			await turn
			if (sandbox === 'vm') {
				// A taskless first prompt still needs the workflow plugin mounted for future turns.
				expect(acquire).toHaveBeenCalledWith(
					expect.objectContaining({
						workflowPluginPath: expect.stringMatching(/workflow-skills$/),
					}),
				)
				expect(run).toHaveBeenCalledOnce()
				expect(release).not.toHaveBeenCalled()
				await closeCodexAppServer('session')
				expect(release).toHaveBeenCalledOnce()
			}
			expect(create).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ eventType: 'message', role: 'assistant', content: prompt }),
			)
		} finally {
			acquire.mockRestore()
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

test('loads the bundled research skill, routes it to PRD and uploads the artifact before auto-advance', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-research-'))
	try {
		installTestAppServer(dir)
		vi.stubEnv('HOME', dir)
		const task = { id: 'task', slug: 'sample', workflow_type: 'prd_tdd', worktree_timing: 'now', sandbox: 'none' }
		const prompt = 'use the rpi:create-research skill for .devflow/tasks/sample'
		const create = vi.fn(async () => ({}))
		const upsertArtifact = vi.fn(async () => ({ artifactId: 'artifact' }))
		const update = vi.fn(async ({ status }: { status?: string }) => {
			if (status === 'running') {
				// Simulate the file on disk at turn completion, written through the task symlink.
				writeFileSync(join(dir, '.devflow/tasks/sample/research.md'), '---\ntype: research\n---\nfindings')
			}
			if (status === 'ready_for_input') expect(upsertArtifact).toHaveBeenCalledOnce()
		})
		const ctx = {
			session: { id: 'session', provider: 'codex', task_id: task.id, working_directory: dir, prompt },
			interruptState: { wasInterrupted: Effect.succeed(false), get: Effect.succeed({ wasInterrupted: false }) },
			services: {
				collections: {
					tasks: { get: () => task },
					sessions: { subscribeChanges: () => ({ unsubscribe: vi.fn() }) },
				},
				orpc: { sessions: { update, events: { create } } },
				daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
				syncService: {
					ensureTaskSync: async () => ({
						createSessionManager: () => ({ upsertArtifact, getCollection: () => undefined }),
					}),
				},
			},
		} as unknown as SessionContext
		await executeCodelayerSlot(ctx)
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ toolName: 'Skill', toolInputJson: { skill: 'rpi:create-research' } }),
		)
		expect(upsertArtifact).toHaveBeenCalledWith(
			expect.objectContaining({ fileName: 'research.md', frontmatter: { type: 'research' } }),
		)
		expect(update).toHaveBeenCalledWith({ sessionId: 'session', status: 'ready_for_input' })
		const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line))
		const settings = requests.find((request) => request.method === 'thread/start').params
		expect(settings.config.sandbox_workspace_write.writable_roots).toEqual([join(dir, '.devflow/artifacts/task')])
		const input = requests.find((request) => request.method === 'turn/start').params.input
		expect(input.at(-1).text).toBe(prompt)
		expect(input[0].text).toContain('skills/create-research/references/research_template.md')
		expect(input[0].text).toContain('suggest /rpi:create-prd')
	} finally {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
})

test.each([
	{ skill: 'iterate-prd', labels: [], reply: '/rpi:iterate-prd Continue with the same choices.' },
	{ skill: 'create-prd', labels: [], reply: 'Yes, that describes the problem.' },
	{ skill: 'create-tdd', labels: [], reply: 'Use separate processes.' },
	{ skill: 'create-structure-outline', labels: [], reply: 'continue', failedLaunch: true },
	{
		skill: 'iterate-tdd',
		labels: [{ name: 'rpi:design-tdd', title: 'design' }],
		reply: 'Proceed with the second option.',
	},
])('reactivates $skill with the prior decision on a reply', async ({ skill, labels, reply, failedLaunch }) => {
	const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-followup-'))
	try {
		installTestAppServer(dir)
		const history = failedLaunch
			? []
			: [
					{ role: 'user', content: 'Only librarians can release a hold.' },
					{ role: 'assistant', content: 'Should volunteers be able to see the queue?' },
				]
		const workflowSkill = vi.fn(async () => ({
			skill: reply.startsWith('/') ? 'create-prd' : skill,
			conversation: history,
		}))
		const create = vi.fn(async () => ({}))
		const ctx = {
			session: {
				id: 'session',
				provider: 'codex',
				working_directory: dir,
				coding_agent_session_id: failedLaunch ? null : 'thread',
				labels,
				prompt: reply,
			},
			interruptState: await createInterruptState(),
			services: {
				daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
				orpc: { sessions: { update: vi.fn(), workflowSkill, events: { create } } },
				collections: { sessions: { subscribeChanges: () => ({ unsubscribe: vi.fn() }) } },
			},
		} as unknown as SessionContext
		await executeCodelayerSlot(ctx, 'session')
		expect(workflowSkill).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session', includeConversation: true })
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ toolName: 'Skill', toolInputJson: { skill: `rpi:${skill}` } }),
		)
		const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line))
		if (failedLaunch) expect(requests.some((row) => row.method === 'thread/start')).toBe(true)
		else expect(requests.find((row) => row.method === 'thread/resume').params.threadId).toBe('thread')
		const input = requests.find((row) => row.method === 'turn/start').params.input
		expect(input).toHaveLength(2)
		expect(input[0].text).toContain(`skills/${skill}/SKILL.md`)
		const phase = skill.endsWith('-prd') ? 'prd' : 'tdd'
		const fileName = failedLaunch
			? 'structure_outline_final_answer_in_worktree.md'
			: `${phase}_final_answer_resolved.md`
		const template = readFileSync(
			new URL(`../../../workflow-skills/skills/${skill}/references/${fileName}`, import.meta.url),
			'utf8',
		)
		expect(input[0].text).toContain(template)
		if (phase === 'prd') expect(input[0].text).toContain('status: approved')
		else expect(input[0].text).not.toContain('status: approved')
		if (history.length) expect(input[0].text).toContain(JSON.stringify(history))
		expect(input[1].text).toBe(reply)
		expect(create).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'message', role: 'user' }))
	} finally {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
})

test.each(['iterate-prd', null])('keeps the task and choices across a handoff with skill %s', async (skill) => {
	const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-handoff-'))
	try {
		installTestAppServer(dir)
		vi.stubEnv('HOME', dir)
		const task = { id: 'task', slug: 'sample', sandbox: 'none' }
		const brief = 'Design a lending policy for the mobile library.'
		const transcript = 'This session was handed off from Claude Code. Prior conversation about library routes.'
		const question = 'Which locations should offer pickup? A. Schools B. Parks C. Both'
		const reply = 'Yes, do C.'
		const conversation = [{ role: 'assistant', content: question }]
		const workflowSkill = vi
			.fn()
			.mockResolvedValueOnce({ skill, conversation: [] })
			.mockResolvedValueOnce({ skill, conversation })
		const getCollection = () => ({ toArray: [{ file_name: 'task.md', content: brief }] })
		const create = vi.fn(async () => ({}))
		const ctx = {
			session: {
				id: 'receiver',
				effort: 'ultra',
				provider: 'codex',
				task_id: task.id,
				handoff_source_session_id: 'source',
				working_directory: dir,
				prompt: transcript,
			},
			interruptState: await createInterruptState(),
			services: {
				collections: {
					tasks: { get: () => task },
					sessions: { subscribeChanges: () => ({ unsubscribe: vi.fn() }) },
				},
				orpc: { sessions: { update: vi.fn(), workflowSkill, events: { create } } },
				daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
				syncService: {
					ensureTaskSync: async () => ({ getCollection, createSessionManager: () => ({ getCollection }) }),
				},
			},
		} as unknown as SessionContext
		await executeCodelayerSlot(ctx)
		const next = { ...ctx, session: { ...ctx.session, coding_agent_session_id: 'thread', prompt: reply } }
		await executeCodelayerSlot(next, 'receiver')
		const followUp = 'Apply that pickup decision.'
		workflowSkill.mockResolvedValue({ skill, conversation })
		await executeCodelayerSlot({ ...next, session: { ...next.session, prompt: followUp } }, 'receiver')
		// A daemon restart releases the process, but the synchronized session still owns its thread.
		await closeCodexAppServer('receiver')
		await executeCodelayerSlot(next, 'receiver')

		const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line))
		const turns = requests.filter((rpc) => rpc.method === 'turn/start')
		expect(workflowSkill.mock.calls.map(([input]) => input.includeConversation)).toEqual([
			false,
			false,
			false,
			true,
		])
		expect(turns).toHaveLength(4)
		expect(turns.map((rpc) => rpc.params.effort)).toEqual(Array(4).fill('ultra'))
		expect(turns.slice(0, 3).map((rpc) => rpc.pid)).toEqual(Array(3).fill(turns[0].pid))
		expect(turns[3].pid).not.toBe(turns[0].pid)
		expect(requests.filter((rpc) => rpc.method === 'thread/start')).toHaveLength(1)
		const resumes = requests.filter((rpc) => rpc.method === 'thread/resume')
		expect(resumes).toHaveLength(1)
		expect(resumes[0].params.threadId).toBe('thread')
		expect(new Set(turns.map((rpc) => rpc.params.threadId))).toEqual(new Set(['thread']))
		expect(turns.map((rpc) => rpc.params.input.at(-1).text)).toEqual([transcript, reply, followUp, reply])
		const launch = turns[0].params.input[0].text
		const recovered = turns[3].params.input[0].text
		expect(launch).not.toContain(transcript)
		expect(launch).toContain(brief)
		expect(recovered).toContain(brief)
		expect(recovered).toContain(question)
		expect(recovered).not.toContain(reply)
		if (skill) {
			for (const turn of turns) expect(turn.params.input[0].text).toContain(`skills/${skill}/SKILL.md`)
		}
		expect(create).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'message', role: 'user' }))
	} finally {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Stop during artifact upload skips the remaining files and the workflow ready transition', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-stop-'))
	try {
		installTestAppServer(dir)
		vi.stubEnv('HOME', dir)
		const task = { id: 'task', slug: 'sample', sandbox: 'none' }
		const stop = [{ type: 'update', value: { id: 'session', status: 'interrupt_requested' } }] as const
		let sendStop: () => Promise<void> = async () => {
			throw new Error('Missing interrupt subscription')
		}
		const upsertArtifact = vi.fn(async () => {
			await sendStop()
			return { artifactId: 'artifact' }
		})
		const update = vi.fn(async ({ status }: { status?: string }) => {
			if (status === 'running') {
				for (const name of ['research.md', 'notes.md']) {
					writeFileSync(join(dir, '.devflow/tasks', task.slug, name), name)
				}
			}
		})
		const ctx = {
			session: { id: 'session', provider: 'codex', task_id: task.id, working_directory: dir, prompt: 'research' },
			interruptState: await createInterruptState(),
			services: {
				collections: {
					tasks: { get: () => task },
					sessions: {
						subscribeChanges: (callback: (changes: typeof stop) => Promise<void>) => {
							sendStop = () => callback(stop)
							return { unsubscribe: vi.fn() }
						},
					},
				},
				shutdown: { isDaemonShuttingDown: () => false },
				orpc: { sessions: { update, events: { create: vi.fn() } } },
				daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
				syncService: {
					ensureTaskSync: async () => ({
						createSessionManager: () => ({ upsertArtifact, getCollection: () => undefined }),
					}),
				},
			},
		} as unknown as SessionContext
		await executeCodelayerSlot(ctx)
		expect(update).not.toHaveBeenCalledWith({ sessionId: 'session', status: 'ready_for_input' })
		expect(update).toHaveBeenCalledWith({ sessionId: 'session', status: 'interrupted' })
		expect(upsertArtifact).toHaveBeenCalledOnce()
	} finally {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
})

/**
 * A fake app-server whose every turn calls the given dynamic tools in order through
 * `item/tool/call`, logs devflow's replies to tool-replies.jsonl, and reports each call as a
 * completed `dynamicToolCall` item carrying the reply, as Codex does.
 */
function installBrowserTestAppServer(
	dir: string,
	calls: ReadonlyArray<{ tool: string; arguments: unknown }>,
	emitMessage = false,
) {
	writeFileSync(
		join(dir, 'codex'),
		`#!/usr/bin/env node
const fs = require('node:fs')
const calls = ${JSON.stringify(calls)}
const send = (message) => console.log(JSON.stringify(message))
const waiting = new Map()
let nextId = 1000
const callTool = (tool, args) => new Promise((resolve) => {
	const id = nextId++
	waiting.set(id, resolve)
	send({ id, method: 'item/tool/call', params: { threadId: 'thread', turnId: 'turn', callId: 'call-' + (id - 1000), namespace: null, tool, arguments: args } })
})
require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
	const message = JSON.parse(line)
	if (message.id !== undefined && message.method === undefined) return waiting.get(message.id)?.(message)
	const { id, method, params } = message
	if (id === undefined) return
	fs.appendFileSync('requests.jsonl', JSON.stringify({ method, params }) + '\\n')
	if (method !== 'turn/start') return send({ id, result: { thread: { id: 'thread' } } })
	send({ id, result: { turn: { id: 'turn' } } })
	for (const call of calls) {
		const index = nextId - 1000
		const reply = await callTool(call.tool, call.arguments)
		fs.appendFileSync('tool-replies.jsonl', JSON.stringify({ tool: call.tool, reply }) + '\\n')
		const result = reply.result ?? {}
		send({ method: 'item/completed', params: { item: {
			type: 'dynamicToolCall', id: 'call-' + index, namespace: null, tool: call.tool, arguments: call.arguments,
			status: reply.error ? 'failed' : 'completed', contentItems: result.contentItems ?? null, success: result.success ?? false,
		} } })
	}
	if (${emitMessage}) send({method:'item/completed',params:{item:{type:'agentMessage',id:'reply',text:'done'}}})
	send({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
})
`,
		{ mode: 0o700 },
	)
	vi.stubEnv('PATH', dir + delimiter + process.env.PATH)
	vi.stubEnv('DEVFLOW_AGENT_SANDBOX', 'none')
	vi.stubEnv('DEVFLOW_DAEMON_FORCE_LOCAL_PLUGIN', 'true')
}

const readJsonLines = (path: string) =>
	readFileSync(path, 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line))

describe('Codex task browser', () => {
	test.each([
		{ enabled: true, thread: null },
		{ enabled: true, thread: 'existing-thread' },
		{ enabled: false, thread: null },
	])('browser tools with the experiment $enabled on thread $thread', async ({ enabled, thread }) => {
		const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-browser-'))
		try {
			installBrowserTestAppServer(dir, [
				{ tool: 'devflow_browser_start', arguments: {} },
				{ tool: 'devflow_browser_navigate', arguments: { url: 'localhost:5173' } },
			])
			vi.stubEnv('HOME', dir)
			const { browser, page, leases, endedTurns } = makeFakeBrowserService()
			page.currentTitle = 'Vite App'
			const github = GithubCredentials.of({
				prepare: () => Effect.succeed(null),
				release: () => Effect.void,
			} as unknown as GithubCredentials['Service'])
			const runPromise = vi.fn((effect: Effect.Effect<unknown, unknown, BrowserService | GithubCredentials>) =>
				Effect.runPromise(
					effect.pipe(
						Effect.provideService(BrowserService, browser),
						Effect.provideService(GithubCredentials, github),
					),
				),
			)
			const task = { id: 'task', sandbox: 'none' }
			const create = vi.fn(async () => ({}))
			const settings = vi.fn(async () => ({ agentBrowserEnabled: enabled }))
			const ctx = {
				session: {
					id: 'browser-session',
					provider: 'codex',
					task_id: task.id,
					working_directory: dir,
					coding_agent_session_id: thread,
					prompt: 'open the dev server',
				},
				interruptState: await createInterruptState(),
				services: {
					daemonRuntime: { runPromise },
					orpc: {
						settings: { get: settings },
						sessions: {
							update: vi.fn(),
							workflowSkill: vi.fn(async () => ({ skill: null, conversation: [] })),
							events: { create },
						},
					},
					collections: {
						tasks: { get: () => task },
						sessions: {
							get: () => ({ status: 'running' }),
							subscribeChanges: () => ({ unsubscribe: vi.fn() }),
						},
					},
					syncService: { ensureTaskSync: async () => null },
				},
			} as unknown as SessionContext
			await executeCodelayerSlot(ctx, thread ? 'browser-session' : undefined)

			const requests = readJsonLines(join(dir, 'requests.jsonl'))
			expect(requests.find((rpc) => rpc.method === 'initialize').params.capabilities).toEqual({
				experimentalApi: true,
			})
			const opened = requests.find((rpc) => rpc.method === (thread ? 'thread/resume' : 'thread/start')).params
			if (enabled && !thread) {
				expect(opened.dynamicTools.map((tool: { name: string }) => tool.name)).toEqual(
					[
						'start',
						'restart',
						'stop',
						'status',
						'navigate',
						'back',
						'forward',
						'reload',
						'wait_for',
						'snapshot',
						'screenshot',
						'console',
						'network',
						'click',
						'type',
						'press',
						'select',
						'hover',
						'resize',
						'evaluate',
					].map((name) => `devflow_browser_${name}`),
				)
			} else {
				// A resumed thread keeps the tools it started with; thread/resume cannot add any.
				expect(opened).not.toHaveProperty('dynamicTools')
			}

			const replies = readJsonLines(join(dir, 'tool-replies.jsonl'))
			if (!enabled) {
				// A thread that started with the tools can still call them after the user turns the experiment off.
				for (const { reply } of replies) {
					expect(reply.result).toEqual({
						success: false,
						contentItems: [
							{ type: 'inputText', text: expect.stringContaining('task browser is turned off') },
						],
					})
				}
				expect(page.visited).toEqual([])
				expect(endedTurns).toEqual([])
				expect(create).toHaveBeenCalledWith(
					expect.objectContaining({
						eventType: 'tool_result',
						toolResultForId: 'call-1',
						toolResultContent: expect.stringContaining('task browser is turned off'),
					}),
				)
				return
			}
			expect(replies.map(({ reply }) => reply.result.success)).toEqual([true, true])
			expect(replies[1].reply.result.contentItems).toEqual([
				{ type: 'inputText', text: expect.stringContaining('Opened http://localhost:5173/') },
			])
			expect(page.visited).toEqual(['http://localhost:5173/'])
			// The page call drives the browser as Codex; start does not take the lease.
			expect(leases).toEqual([{ taskId: task.id, sessionId: 'browser-session', agent: 'codex' }])
			// The turn's end hands the browser back to the user.
			expect(endedTurns).toEqual(['browser-session'])
			// No approval row: the fake services have no approvals collection to write one to.
			expect(create).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: 'tool_call',
					toolCallId: 'call-1',
					toolName: 'mcp__browser__navigate',
					toolInputJson: { url: 'localhost:5173' },
				}),
			)
			expect(create).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: 'tool_result',
					toolResultForId: 'call-1',
					toolResultContent: expect.stringMatching(
						/^Opened http:\/\/localhost:5173\/\nStatus: 200\nTitle: Vite App$/,
					),
				}),
			)
			expect(create).toHaveBeenCalledWith(
				expect.objectContaining({ eventType: 'tool_call', toolName: 'mcp__browser__start' }),
			)
		} finally {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('a session without a task gets no browser tools', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-browser-taskless-'))
		try {
			installTestAppServer(dir)
			const settings = vi.fn(async () => ({ agentBrowserEnabled: true }))
			const ctx = {
				session: { id: 'browser-session', provider: 'codex', working_directory: dir, prompt: 'hello' },
				interruptState: await createInterruptState(),
				services: {
					daemonRuntime: { runPromise: vi.fn().mockResolvedValue(null) },
					orpc: { settings: { get: settings }, sessions: { update: vi.fn(), events: { create: vi.fn() } } },
					collections: { sessions: { subscribeChanges: () => ({ unsubscribe: vi.fn() }) } },
				},
			} as unknown as SessionContext
			await executeCodelayerSlot(ctx)
			const start = readJsonLines(join(dir, 'requests.jsonl')).find((rpc) => rpc.method === 'thread/start')
			expect(start.params).not.toHaveProperty('dynamicTools')
			expect(settings).not.toHaveBeenCalled()
		} finally {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

test.each(['bypass', 'request'] as const)(
	'Codex dispatches worker tools and journals their responses with %s permissions',
	async (permission) => {
		const dir = mkdtempSync(join(tmpdir(), 'devflow-codex-workers-'))
		try {
			const source = 'export default async function(job) { await job.commit(job.input); return job.input }'
			const args = { key: 'save-input', source, input: { text: 'sample' } }
			const workerId = crypto.randomUUID()
			const jobId = crypto.randomUUID()
			const sessionId = crypto.randomUUID()
			const saved = { workerId, jobId }
			const calls = [
				{ tool: 'devflow_run_worker_script', arguments: args },
				{ tool: 'devflow_inspect_worker', arguments: { jobId } },
				{ tool: 'devflow_resume_worker_script', arguments: { jobId } },
				{
					tool: 'devflow_prompt_worker',
					arguments: {
						workerId,
						key: 'followup',
						prompt: 'Review the result.',
						sessionId: crypto.randomUUID(),
					},
				},
			]
			installBrowserTestAppServer(dir, calls, true)
			vi.stubEnv('HOME', dir)
			const orchestrate = vi.fn().mockResolvedValue(saved)
			const approval = vi.fn().mockResolvedValue({ behavior: 'deny', message: 'operator declined' })
			const eventRuns: Array<string | undefined> = []
			const create = vi.fn().mockImplementation(async () => {
				eventRuns.push(workerRunContext.getStore())
				return {}
			})
			const generations = [crypto.randomUUID(), crypto.randomUUID()] as const
			const task = { id: workerId, project_id: crypto.randomUUID(), sandbox: 'none' }
			const ctx = {
				session: {
					id: sessionId,
					worker_run_id: generations[0],
					task_id: task.id,
					permissions_mode: permission === 'bypass' ? 'bypass' : 'default',
					provider: 'codex',
					working_directory: dir,
					prompt: 'Schedule a job.',
				},
				interruptState: await createInterruptState(),
				services: {
					daemonRuntime: { runPromise: approval },
					orpc: {
						settings: { get: async () => ({ agentBrowserEnabled: false }) },
						workers: { orchestrate },
						sessions: { update: vi.fn(), events: { create } },
					},
					collections: {
						tasks: { get: () => task },
						sessions: {
							get: () => ({ status: 'running' }),
							subscribeChanges: () => ({ unsubscribe: vi.fn() }),
						},
					},
					syncService: { ensureTaskSync: async () => null },
				},
			} as unknown as SessionContext
			try {
				for (const generation of generations) {
					await workerRunContext.run(generation, () =>
						executeCodelayerSlot({ ...ctx, session: { ...ctx.session, worker_run_id: generation } }),
					)
				}
			} finally {
				await closeCodexAppServer(sessionId)
			}
			const records = readJsonLines(join(dir, 'requests.jsonl'))
			expect(records.filter((r) => r.method === 'thread/start')).toHaveLength(1)
			expect(records.filter((r) => r.method === 'turn/start')).toHaveLength(2)
			const opened = records.find((request) => request.method === 'thread/start')
			expect(opened.params.dynamicTools.map((spec: { name: string }) => spec.name)).toEqual(
				expect.arrayContaining([
					'devflow_spawn_worker',
					'devflow_prompt_worker',
					'devflow_inspect_worker',
					'devflow_resume_worker_script',
					'devflow_run_worker_script',
					'devflow_list_workers',
				]),
			)
			const allowedActions = [
				{ sessionId, action: { ...args, kind: 'run_script' } },
				{ sessionId, action: { jobId, kind: 'status' } },
				{ sessionId, action: { jobId, kind: 'resume_script' } },
			]
			expect(orchestrate.mock.calls.map(([request]) => request)).toEqual(
				generations.flatMap(() => (permission === 'bypass' ? allowedActions : [allowedActions[1]])),
			)
			expect(eventRuns).toEqual(generations.flatMap((gen) => Array(2 * calls.length + 1).fill(gen)))
			expect(create.mock.invocationCallOrder[0]).toBeLessThan(orchestrate.mock.invocationCallOrder[0]!)
			const replies = readJsonLines(join(dir, 'tool-replies.jsonl'))
			expect(replies.map((reply) => reply.reply.result.success)).toEqual(
				generations.flatMap(() =>
					permission === 'bypass' ? [true, true, true, false] : [false, true, false, false],
				),
			)
			expect(create).toHaveBeenCalledWith(
				expect.objectContaining({ toolName: 'mcp__devflow__run_worker_script', toolInputJson: args }),
			)
			expect(create).toHaveBeenCalledWith(
				expect.objectContaining({ eventType: 'tool_result', toolResultContent: JSON.stringify(saved) }),
			)
		} finally {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		}
	},
)
