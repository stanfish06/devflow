import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
	type DockerDialError,
	execDial,
	execDialArgs,
	githubCredentialMounts,
	liveAgentContainer,
	sandboxEnvironment,
	sandboxLaunch,
	sandboxRunArgs,
} from '@/devflow/docker-sandbox'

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

describe('task browser access to agent containers', () => {
	const TASK_ID = '019b049c-950d-7baa-b9a8-b9364599319b'

	it('labels an agent container with its task', () => {
		const args = sandboxRunArgs({
			name: 'devflow-agent-abc',
			cwd: '/work',
			mounts: ['/work'],
			env: { ANTHROPIC_API_KEY: 'sk-ant' },
			command: ['claude', '--print'],
			taskId: TASK_ID,
		})
		expect(args.join(' ')).toContain(`--label devflow.agent=1 --label devflow.task=${TASK_ID} --user`)
		expect(args.slice(-2)).toEqual(['claude', '--print'])
		expect(sandboxRunArgs({ name: 'n', cwd: '/w', mounts: [], env: {}, command: [] })).not.toContain(
			`devflow.task=${TASK_ID}`,
		)
	})

	it("finds the task's newest running agent container by its labels", async () => {
		const docker = vi.fn(async (_args: readonly string[]) => ({
			code: 0,
			stdout: 'newest\nolder\n',
			stderr: '',
		}))
		expect(await liveAgentContainer(TASK_ID, docker)).toBe('newest')
		expect(docker).toHaveBeenCalledWith([
			'ps',
			'--quiet',
			'--no-trunc',
			'--filter',
			'label=devflow.agent=1',
			'--filter',
			`label=devflow.task=${TASK_ID}`,
		])
		docker.mockResolvedValue({ code: 0, stdout: '', stderr: '' })
		expect(await liveAgentContainer(TASK_ID, docker)).toBeNull()
		docker.mockResolvedValue({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' })
		await expect(liveAgentContainer(TASK_ID, docker)).rejects.toThrow('Cannot connect to the Docker daemon')
	})

	it('dials with docker exec and the image Node, the host and port after --', () => {
		const args = execDialArgs('container-a', 'localhost', 5173)
		expect(args.slice(0, 6)).toEqual(['exec', '-i', 'container-a', 'node', '-e', expect.any(String)])
		expect(args.slice(6)).toEqual(['--', 'localhost', '5173'])
	})

	describe('execDial, with local Node standing in for the container', () => {
		let echo: Server
		let echoPort: number
		/** Runs the dial script locally: `docker exec -i <container> node …` becomes `node …`. */
		const local = vi.fn((command: string, args: readonly string[], options: object) =>
			args[0] === 'exec' && args[3] === 'node'
				? spawn(process.execPath, args.slice(4), options)
				: spawn(command, args, options),
		)

		beforeAll(async () => {
			echo = createServer((socket) => socket.pipe(socket))
			await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
			echoPort = (echo.address() as AddressInfo).port
		})
		afterAll(() => new Promise<void>((resolve) => echo.close(() => resolve())))

		it('relays bytes both ways and ends the child with the connection', async () => {
			const connection = await execDial('container-a', '127.0.0.1', echoPort, local as never)
			const received: Buffer[] = []
			connection.on('data', (chunk: Buffer) => received.push(chunk))
			connection.write('hello from the browser')
			await vi.waitFor(() => expect(Buffer.concat(received).toString()).toBe('hello from the browser'))
			const child = local.mock.results.at(-1)?.value as ReturnType<typeof spawn>
			connection.destroy()
			await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true))
		})

		it('reports a refused connection inside the container with its code', async () => {
			const closed = createServer()
			await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
			const port = (closed.address() as AddressInfo).port
			await new Promise<void>((resolve) => closed.close(() => resolve()))
			const error = (await execDial('container-a', '127.0.0.1', port, local as never).catch(
				(caught: unknown) => caught,
			)) as DockerDialError
			expect(error.code).toBe('ECONNREFUSED')
		})

		it('reports a docker failure (a container that is gone) as EDOCKEREXEC', async () => {
			const gone = vi.fn((_command: string, _args: readonly string[], options: object) =>
				spawn(
					process.execPath,
					['-e', "process.stderr.write('Error response from daemon: No such container: container-a\\n');process.exit(1)"],
					options,
				),
			)
			const error = (await execDial('container-a', 'localhost', 5173, gone as never).catch(
				(caught: unknown) => caught,
			)) as DockerDialError
			expect(error.code).toBe('EDOCKEREXEC')
			expect(error.message).toContain('No such container: container-a')
		})
	})
})
