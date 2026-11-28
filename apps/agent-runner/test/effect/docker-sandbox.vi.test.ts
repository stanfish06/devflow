import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
	AGENT_CONTAINER_LABEL,
	agentContainerLabels,
	createDockerSandboxSpawner,
	dockerCliEnvironment,
	dockerRunArgs,
	githubCredentialMounts,
	pickAgentContainer,
	removeStaleSandboxContainers,
	sandboxEnvironment,
	sandboxLaunch,
	TERMINAL_CONTAINER_LABEL,
} from '@/devflow/docker-sandbox'

// Only `spawn` is replaced, so starting an agent container records its docker argv instead.
const { spawnCalls } = vi.hoisted(() => ({
	spawnCalls: [] as Array<{ command: string; args: string[]; env: Record<string, string | undefined> }>,
}))
vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:child_process')>()
	return {
		...actual,
		spawn: (command: string, args: string[], options: { env: Record<string, string | undefined> }) => {
			spawnCalls.push({ command, args, env: options.env })
			return { stderr: { on: () => undefined }, kill: () => true }
		},
	}
})

const SESSION_ID = '01a20f22-9699-78f3-badc-974bce4771af'

const scratch = mkdtempSync(join(tmpdir(), 'docker-sandbox-'))
const runDirectory = join(scratch, 'devflow', 'run')
const githubDirectory = join(runDirectory, SESSION_ID, 'github')
const GITHUB_ENV = { GH_CONFIG_DIR: join(githubDirectory, 'gh'), GIT_CONFIG_GLOBAL: join(githubDirectory, 'gitconfig') }

const previousDevflowHome = process.env.DEVFLOW_HOME
beforeAll(() => {
	process.env.DEVFLOW_HOME = join(scratch, 'devflow')
	mkdirSync(GITHUB_ENV.GH_CONFIG_DIR, { recursive: true })
})
afterAll(() => {
	if (previousDevflowHome === undefined) delete process.env.DEVFLOW_HOME
	else process.env.DEVFLOW_HOME = previousDevflowHome
	rmSync(scratch, { recursive: true, force: true })
})

/** The env the SDK hands the spawner: the query options' env plus its own additions. */
const sdkEnv = {
	PATH: '/usr/bin',
	ANTHROPIC_API_KEY: 'sk-ant',
	CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
	DATABASE_URL: 'postgres://secret',
	GH_TOKEN: 'host-token',
	GIT_AUTHOR_NAME: 'Host',
	DEVFLOW_SESSION_ID: SESSION_ID,
}

describe('sandboxEnvironment', () => {
	const configDir = '/home/me/.devflow/sandbox/claude'

	it('passes the two credential pointers and drops every override when the session has an account', () => {
		const env = sandboxEnvironment(
			// The query options already stripped the overrides; a stray one must still not get in.
			{ ...sdkEnv, ...GITHUB_ENV, GITHUB_TOKEN: 'host-token-2', GIT_COMMITTER_EMAIL: 'host@example.com' },
			{ configDir, githubEnv: GITHUB_ENV },
		)
		expect(env).toEqual({
			ANTHROPIC_API_KEY: 'sk-ant',
			CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
			DEVFLOW_SESSION_ID: SESSION_ID,
			...GITHUB_ENV,
			CLAUDE_CONFIG_DIR: configDir,
			HOME: join(configDir, 'home'),
		})
	})

	it('takes the pointers only from the session, never from the inherited env', () => {
		const env = sandboxEnvironment(
			{ ...sdkEnv, GH_CONFIG_DIR: '/home/me/.config/gh', GIT_CONFIG_GLOBAL: '/home/me/.gitconfig' },
			{ configDir, githubEnv: GITHUB_ENV },
		)
		expect(env).toMatchObject(GITHUB_ENV)
	})

	it("keeps exactly today's variables for a host-login session", () => {
		const env = sandboxEnvironment(
			{ ...sdkEnv, GH_CONFIG_DIR: '/home/me/.config/gh', GIT_CONFIG_GLOBAL: '/home/me/.gitconfig' },
			{ configDir, githubEnv: null },
		)
		expect(env).toEqual({
			ANTHROPIC_API_KEY: 'sk-ant',
			CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
			GH_TOKEN: 'host-token',
			GIT_AUTHOR_NAME: 'Host',
			DEVFLOW_SESSION_ID: SESSION_ID,
			CLAUDE_CONFIG_DIR: configDir,
			HOME: join(configDir, 'home'),
		})
	})
})

describe('sandboxLaunch', () => {
	const cwd = mkdtempSync(join(scratch, 'worktree-'))

	it("mounts the session's credential directory at its host path", () => {
		const launch = sandboxLaunch(
			{ cwd, args: [], env: { ...sdkEnv, ...GITHUB_ENV } },
			{ cwd, mountPaths: [], githubEnv: GITHUB_ENV },
		)
		expect(launch.mounts).toEqual(expect.arrayContaining(githubCredentialMounts(GITHUB_ENV)))
		expect(githubCredentialMounts(GITHUB_ENV)).toEqual([GITHUB_ENV.GH_CONFIG_DIR, githubDirectory])
		expect(launch.env).toMatchObject(GITHUB_ENV)
		expect(launch.env).not.toHaveProperty('GH_TOKEN')
	})

	it('mounts nothing extra for a host-login session', () => {
		const launch = sandboxLaunch({ cwd, args: [], env: sdkEnv }, { cwd, mountPaths: [], githubEnv: null })
		expect(launch.mounts.some((mount) => mount?.startsWith(runDirectory))).toBe(false)
		expect(launch.env).toMatchObject({ GH_TOKEN: 'host-token' })
	})
})

describe('dockerRunArgs', () => {
	const spec = {
		name: 'devflow-agent-0123456789ab',
		labels: ['devflow.agent=1', 'devflow.task=t-1'],
		cwd: '/work/tree',
		mounts: ['/work/tree', '/sandbox/claude'],
		envKeys: ['ANTHROPIC_API_KEY', 'HOME'],
		command: ['claude', '--print'],
		user: '501:20',
		image: 'devflow-agent:test',
	}

	it('labels the container, mounts at the same paths and passes env by name only', () => {
		expect(dockerRunArgs({ ...spec, tty: false })).toEqual([
			'run',
			'--rm',
			'-i',
			'--name',
			'devflow-agent-0123456789ab',
			'--label',
			'devflow.agent=1',
			'--label',
			'devflow.task=t-1',
			'--user',
			'501:20',
			'--workdir',
			'/work/tree',
			'--volume',
			'/work/tree:/work/tree',
			'--volume',
			'/sandbox/claude:/sandbox/claude',
			'--env',
			'ANTHROPIC_API_KEY',
			'--env',
			'HOME',
			'devflow-agent:test',
			'claude',
			'--print',
		])
	})

	it('allocates a TTY only for a terminal', () => {
		const agent = dockerRunArgs({ ...spec, tty: false })
		const terminal = dockerRunArgs({ ...spec, tty: true })
		expect(agent).toContain('-i')
		expect(agent).not.toContain('-it')
		expect(terminal).toContain('-it')
		expect(terminal.map((arg) => (arg === '-it' ? '-i' : arg))).toEqual(agent)
	})

	it("gives the docker CLI the container's values plus its own PATH, HOME and DOCKER_* settings", () => {
		expect(
			dockerCliEnvironment(
				{ ANTHROPIC_API_KEY: 'sk-ant', HOME: '/sandbox/claude/home' },
				{ PATH: '/usr/bin', HOME: '/home/me', DOCKER_HOST: 'unix:///run/docker.sock', SECRET: 'x' },
			),
		).toEqual({
			ANTHROPIC_API_KEY: 'sk-ant',
			HOME: '/home/me',
			PATH: '/usr/bin',
			DOCKER_HOST: 'unix:///run/docker.sock',
		})
	})
})

describe('agent containers', () => {
	it('carry the task and session labels', () => {
		expect(agentContainerLabels({ taskId: 't-1', sessionId: 's-1' })).toEqual([
			AGENT_CONTAINER_LABEL,
			'devflow.task=t-1',
			'devflow.session=s-1',
		])
		// A session without a task keeps only what it has.
		expect(agentContainerLabels({ taskId: null, sessionId: 's-1' })).toEqual([
			AGENT_CONTAINER_LABEL,
			'devflow.session=s-1',
		])
	})

	it("are started with both labels and the env's keys, never its values", () => {
		spawnCalls.length = 0
		const cwd = mkdtempSync(join(scratch, 'worktree-'))
		const spawner = createDockerSandboxSpawner({
			cwd,
			mountPaths: [],
			githubEnv: null,
			taskId: 't-1',
			sessionId: 's-1',
		})
		spawner({
			command: 'claude',
			args: ['--print'],
			cwd,
			env: sdkEnv,
			signal: new AbortController().signal,
		} as SpawnOptions)
		const [call] = spawnCalls
		expect(call?.command).toBe('docker')
		const args = call?.args ?? []
		expect(args.slice(0, 3)).toEqual(['run', '--rm', '-i'])
		const labels = args.flatMap((arg, i) => (args[i - 1] === '--label' ? [arg] : []))
		expect(labels).toEqual([AGENT_CONTAINER_LABEL, 'devflow.task=t-1', 'devflow.session=s-1'])
		expect(args.slice(-2)).toEqual(['claude', '--print'])
		expect(args.join(' ')).not.toContain('sk-ant')
		expect(call?.env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant' })
	})

	it("pick the session's own container, else the newest", () => {
		const containers = [
			{ id: 'newest', sessionId: 's-2' },
			{ id: 'mine', sessionId: 's-1' },
			{ id: 'unlabelled', sessionId: '' },
		]
		expect(pickAgentContainer(containers, 's-1')?.id).toBe('mine')
		expect(pickAgentContainer(containers, 's-9')?.id).toBe('newest')
		expect(pickAgentContainer([], 's-1')).toBeNull()
	})
})

describe('removeStaleSandboxContainers', () => {
	it('removes agent and terminal containers, each found by its own label', () => {
		const calls: string[][] = []
		removeStaleSandboxContainers((args) => {
			calls.push([...args])
			if (args.includes(`label=${AGENT_CONTAINER_LABEL}`)) return { status: 0, stdout: 'a1\na2\n' }
			if (args.includes(`label=${TERMINAL_CONTAINER_LABEL}`)) return { status: 0, stdout: 't1\n' }
			return { status: 0, stdout: '' }
		})
		expect(calls).toEqual([
			['ps', '-aq', '--filter', `label=${AGENT_CONTAINER_LABEL}`],
			['ps', '-aq', '--filter', `label=${TERMINAL_CONTAINER_LABEL}`],
			['rm', '-f', 'a1', 'a2', 't1'],
		])
	})

	it('does nothing when docker does not answer, or nothing is left over', () => {
		const calls: string[][] = []
		removeStaleSandboxContainers((args) => {
			calls.push([...args])
			return { status: 1, stdout: '' }
		})
		expect(calls).toHaveLength(1)
		calls.length = 0
		removeStaleSandboxContainers((args) => {
			calls.push([...args])
			return { status: 0, stdout: '' }
		})
		expect(calls.map((call) => call[0])).toEqual(['ps', 'ps'])
	})
})
