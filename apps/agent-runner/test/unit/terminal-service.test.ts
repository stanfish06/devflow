import { decodeChannelFrame, type HostControl, type HostOpen } from '@devflow/schemas/zod/terminal/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentEnvironment } from '@/devflow/agent-env'
import {
	AGENT_CONTAINER_LABEL,
	agentContainerLabels,
	type DockerResult,
	type DockerRunner,
	dockerRunArgs,
	dockerUser,
	TERMINAL_CONTAINER_LABEL,
} from '@/devflow/docker-sandbox'
import type { Pty, PtySpawner, PtySpawnOptions } from '@/devflow/terminal/pty'
import {
	expandWorkingDirectory,
	resolveTerminalCommand,
	type TerminalDockerSources,
	terminalContainerName,
	type TerminalVmLease,
	type TerminalVmSources,
} from '@/devflow/terminal/terminal-command'
import { type TerminalEnvSources, terminalEnvironment } from '@/devflow/terminal/terminal-env'
import { terminalDaemonUrl } from '@/devflow/terminal/terminal-link'
import {
	type TerminalOutbound,
	TerminalService,
	type TerminalSources,
	terminalIdleTimeoutMs,
} from '@/devflow/terminal/terminal-service'
import { SHARED_VM, taskVmName, VmBusyError, type VmLeaseInput, vmNameFor } from '@/devflow/vm-sandbox'

const HOST = 'host-1'
const TASK = '0193a3d9-0000-7000-8000-000000000001'
const OTHER_TASK = '0193a3d9-0000-7000-8000-000000000009'
const SESSION = '0193a3d9-0000-7000-8000-000000000002'
const CHANNEL = '0123456789abcdef0123456789abcdef'
const SECOND = 'fedcba9876543210fedcba9876543210'
const THIRD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const IDLE_MS = 60_000
const GITHUB_ENV = { GH_CONFIG_DIR: '/run/s/github/gh', GIT_CONFIG_GLOBAL: '/run/s/github/gitconfig' }
const COMMIT_ENV = { DEVFLOW_SESSION_ID: SESSION, GIT_CONFIG_COUNT: '1' }
const INHERITED_ENV = {
	PATH: '/usr/bin',
	SHELL: '/bin/zsh',
	DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: 'secret',
	HOME: '/home/u',
	PWD: '/daemon',
	OLDPWD: '/before',
	GH_TOKEN: 'host-token',
}

type FakePty = Pty & {
	readonly argv: readonly string[]
	readonly options: PtySpawnOptions
	readonly written: Uint8Array[]
	readonly sizes: Array<[number, number]>
	killed: boolean
}

function fakeSpawner(fail?: Error) {
	const spawned: FakePty[] = []
	const spawner: PtySpawner = {
		spawn(argv, options) {
			if (fail) throw fail
			const pty: FakePty = {
				argv,
				options,
				written: [],
				sizes: [],
				killed: false,
				write: (bytes) => pty.written.push(bytes),
				resize: (cols, rows) => pty.sizes.push([cols, rows]),
				kill: () => {
					pty.killed = true
				},
			}
			spawned.push(pty)
			return pty
		},
	}
	return { spawner, spawned }
}

/** GitHub credentials and commit attribution that record who prepared and released what. */
function fakeEnvironment(options: { account?: boolean; fail?: Error; prepare?: Promise<void> } = {}) {
	const calls: string[] = []
	const sources: TerminalEnvSources = {
		githubCredentials: {
			prepare: async (input) => {
				calls.push(`prepare:${input.sessionId}:${input.scope}`)
				await options.prepare
				if (options.fail) throw options.fail
				return options.account ? GITHUB_ENV : null
			},
			release: async (sessionId) => {
				calls.push(`release:${sessionId}`)
			},
		},
		commitAttributionEnv: async ({ sessionId }) => {
			calls.push(`attribution:${sessionId}`)
			return COMMIT_ENV
		},
	}
	/** Holds still prepared and not yet released. */
	const held = () =>
		calls.filter((call) => call.startsWith('prepare:')).length -
		calls.filter((call) => call.startsWith('release:')).length
	return { sources, calls, held }
}

/** A VM manager that records each lease, what it ran, and what it cleaned up and released. */
function fakeVms(options: { fail?: Error; acquire?: Promise<void> } = {}) {
	const calls: string[] = []
	const inputs: VmLeaseInput[] = []
	const leases: Array<TerminalVmLease & { released: boolean; env?: Readonly<Record<string, string>> }> = []
	const sources: TerminalVmSources = {
		agentPaths: async ({ agent }) => {
			calls.push(`paths:${agent}`)
			return { paths: ['/plugins/rpi', '/artifacts'], workflowPluginPath: '/plugins/rpi' }
		},
		acquire: async (input) => {
			inputs.push(input)
			calls.push('acquire')
			await options.acquire
			if (options.fail) throw options.fail
			const name = vmNameFor(input)
			const lease: (typeof leases)[number] = {
				name,
				released: false,
				terminalCommand: ({ cwd, env }) => {
					lease.env = env
					return {
						argv: [
							'limactl',
							'shell',
							`--workdir=${cwd}`,
							name,
							'--',
							'devflow-exec',
							'pid',
							'env',
							'bash',
							'-l',
						],
						env: { PATH: '/lima/bin', TERM: env.TERM ?? '' },
						cleanup: () => calls.push('cleanup'),
					}
				},
				release: () => {
					lease.released = true
					calls.push('release')
				},
			}
			leases.push(lease)
			return lease
		},
	}
	/** Leases acquired and not yet released. */
	const held = () => leases.filter((lease) => !lease.released).length
	return { sources, calls, inputs, leases, held }
}

/**
 * A docker CLI that answers `ps` with the task's running agent containers (newest first, as docker
 * lists them), `inspect` with whether a container still runs, and records every call.
 */
function fakeDocker(
	options: {
		containers?: Array<{ id: string; sessionId: string }>
		running?: boolean
		psFailure?: string
	} = {},
) {
	const calls: string[][] = []
	const run: DockerRunner = async (args): Promise<DockerResult> => {
		calls.push([...args])
		switch (args[0]) {
			case 'ps':
				if (options.psFailure) return { status: 1, stdout: '', stderr: options.psFailure }
				return {
					status: 0,
					stdout: (options.containers ?? []).map(({ id, sessionId }) => `${id}\t${sessionId}\n`).join(''),
					stderr: '',
				}
			case 'inspect':
				return options.running
					? { status: 0, stdout: 'true\n', stderr: '' }
					: { status: 1, stdout: '', stderr: 'Error: No such object' }
			default:
				return { status: 0, stdout: '', stderr: '' }
		}
	}
	const mounts = ['/work/tree', '/sandbox/claude', '/plugins/rpi', '/repo/.git']
	const mountInputs: unknown[] = []
	const sources: TerminalDockerSources = {
		run,
		agentMounts: async (input) => {
			mountInputs.push(input)
			return mounts
		},
	}
	return { sources, calls, mounts, mountInputs }
}

type SessionRow = NonNullable<ReturnType<TerminalSources['sessions']['get']>>
type TaskRow = NonNullable<ReturnType<TerminalSources['tasks']['get']>>
type TaskChanges = Parameters<Parameters<TerminalSources['tasks']['subscribeChanges']>[0]>[0]

function setup(
	options: {
		sessions?: SessionRow[]
		tasks?: Record<string, TaskRow>
		fail?: Error
		hostDefaultSandbox?: string
		idleTimeoutMs?: number
		replayBytes?: number
		environment?: ReturnType<typeof fakeEnvironment>
		vms?: ReturnType<typeof fakeVms>
		docker?: ReturnType<typeof fakeDocker>
	} = {},
) {
	const sessions = options.sessions ?? [
		{ id: SESSION, task_id: TASK, host_id: HOST, working_directory: '/work/tree' },
	]
	const tasks = options.tasks ?? { [TASK]: { sandbox: 'none' } }
	const sent: TerminalOutbound[] = []
	const { spawner, spawned } = fakeSpawner(options.fail)
	const environment = options.environment ?? fakeEnvironment()
	const vms = options.vms ?? fakeVms()
	const docker = options.docker ?? fakeDocker()
	const watchers = new Set<(changes: TaskChanges) => void>()
	/** Archive a task the way sync would: the row changes, and subscribers hear about it. */
	const archive = (taskId: string) => {
		tasks[taskId] = { ...tasks[taskId], archived: true }
		for (const watcher of watchers) watcher([{ value: { id: taskId, archived: true } }])
	}
	const service = new TerminalService({
		collections: {
			sessions: { get: (id) => sessions.find((session) => session.id === id) },
			tasks: {
				get: (id) => tasks[id],
				subscribeChanges: (callback) => {
					watchers.add(callback)
					return { unsubscribe: () => watchers.delete(callback) }
				},
			},
		},
		hostId: HOST,
		spawner,
		send: (frame) => sent.push(frame),
		environment: environment.sources,
		vms: vms.sources,
		docker: docker.sources,
		inheritedEnv: INHERITED_ENV,
		hostDefaultSandbox: options.hostDefaultSandbox ?? 'none',
		homeDirectory: '/home/u',
		taskSyncTimeoutMs: 50,
		idleTimeoutMs: options.idleTimeoutMs ?? IDLE_MS,
		replayBytes: options.replayBytes,
	})
	const controls = () => sent.filter((frame): frame is HostControl => !(frame instanceof Uint8Array))
	const frames = () => sent.filter((frame): frame is Uint8Array => frame instanceof Uint8Array)
	/** The payloads framed for one channel, as text. */
	const output = (id: string) =>
		frames()
			.map((frame) => decodeChannelFrame(frame))
			.filter((frame) => frame?.id === id)
			.map((frame) => new TextDecoder().decode(frame?.bytes))
	return { service, spawned, sent, controls, frames, output, archive, watchers, environment, vms, docker }
}

const bytes = (text: string) => new TextEncoder().encode(text)

const open = (overrides: Partial<HostOpen> = {}): HostOpen => ({
	t: 'open',
	id: CHANNEL,
	taskId: TASK,
	sessionId: SESSION,
	userId: 'user-1',
	cols: 100,
	rows: 30,
	...overrides,
})

describe('TerminalService', () => {
	it('starts a login shell for a `none` task in the session worktree with TERM and COLORTERM', async () => {
		const { service, spawned, controls } = setup()
		await service.open(open())
		expect(spawned).toHaveLength(1)
		const [pty] = spawned
		expect(pty?.argv).toEqual(['/bin/zsh', '-l'])
		expect(pty?.options.cwd).toBe('/work/tree')
		expect(pty?.options.cols).toBe(100)
		expect(pty?.options.rows).toBe(30)
		expect(pty?.options.env).toMatchObject({
			PATH: '/usr/bin',
			PWD: '/work/tree',
			TERM: 'xterm-256color',
			COLORTERM: 'truecolor',
		})
		expect(pty?.options.env).not.toHaveProperty('DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY')
		expect(controls()).toEqual([{ t: 'opened', id: CHANNEL, kind: 'none', cwd: '/work/tree', target: 'host' }])
	})

	it('expands a ~ working directory against the host home', async () => {
		const { service, spawned } = setup({
			sessions: [{ id: SESSION, task_id: TASK, host_id: HOST, working_directory: '~/.devflow/workspaces/t' }],
		})
		await service.open(open())
		expect(spawned[0]?.options.cwd).toBe('/home/u/.devflow/workspaces/t')
	})

	it('refuses a session from another task', async () => {
		const { service, spawned, controls } = setup()
		await service.open(open({ taskId: OTHER_TASK }))
		expect(spawned).toHaveLength(0)
		expect(controls()).toEqual([{ t: 'exited', id: CHANNEL, code: null, reason: 'session not found on this host' }])
	})

	it('refuses a session on another host, and one this host has never seen', async () => {
		const elsewhere = setup({
			sessions: [{ id: SESSION, task_id: TASK, host_id: 'host-2', working_directory: '/work/tree' }],
		})
		await elsewhere.service.open(open())
		expect(elsewhere.spawned).toHaveLength(0)
		expect(elsewhere.controls()[0]).toMatchObject({ t: 'exited', reason: 'session not found on this host' })

		const unknown = setup({ sessions: [] })
		await unknown.service.open(open())
		expect(unknown.spawned).toHaveLength(0)
		expect(unknown.controls()[0]).toMatchObject({ t: 'exited', reason: 'session not found on this host' })
	})

	it('follows the host default for a task without its own sandbox', async () => {
		const { service, controls } = setup({ tasks: { [TASK]: { sandbox: null } }, hostDefaultSandbox: 'docker' })
		await service.open(open())
		expect(controls()[0]).toMatchObject({ t: 'opened', kind: 'docker', target: 'fresh container (agent idle)' })
	})

	it('refuses a task that has not synced to this host', async () => {
		const { service, spawned, controls } = setup({ tasks: {} })
		await service.open(open())
		expect(spawned).toHaveLength(0)
		expect(controls()[0]).toMatchObject({ t: 'exited', id: CHANNEL, code: null })
		expect((controls()[0] as { reason: string }).reason).toMatch(/has not synced to this host/)
	})

	it('reports a shell that cannot start', async () => {
		const { service, controls } = setup({ fail: new Error('ENOENT: no such file or directory') })
		await service.open(open())
		expect(controls()).toEqual([
			{
				t: 'exited',
				id: CHANNEL,
				code: null,
				reason: 'could not start the shell: ENOENT: no such file or directory',
			},
		])
	})

	it('relays output as channel frames, and input and resizes to the PTY', async () => {
		const { service, spawned, frames } = setup()
		await service.open(open())
		const pty = spawned[0]
		pty?.options.onData(new TextEncoder().encode('/work/tree\r\n'))
		const frame = decodeChannelFrame(frames()[0] ?? new Uint8Array())
		expect(frame?.id).toBe(CHANNEL)
		expect(new TextDecoder().decode(frame?.bytes)).toBe('/work/tree\r\n')

		service.write(CHANNEL, new TextEncoder().encode('pwd\r'))
		expect(new TextDecoder().decode(pty?.written[0])).toBe('pwd\r')
		service.handle({ t: 'resize', id: CHANNEL, cols: 120, rows: 40 })
		expect(pty?.sizes).toEqual([[120, 40]])
	})

	it('sends exited when the PTY ends', async () => {
		const { service, spawned, controls } = setup()
		await service.open(open())
		spawned[0]?.options.onExit(0)
		expect(controls().at(-1)).toEqual({ t: 'exited', id: CHANNEL, code: 0, reason: 'shell exited' })
		expect(service.size).toBe(0)
		// Late output from an ended PTY goes nowhere.
		spawned[0]?.options.onData(new TextEncoder().encode('late'))
		expect(service.size).toBe(0)
	})

	it('ends the shell on close and tells the client why', async () => {
		const { service, spawned, controls } = setup()
		await service.open(open())
		service.handle({ t: 'close', id: CHANNEL })
		expect(spawned[0]?.killed).toBe(true)
		expect(service.size).toBe(0)
		spawned[0]?.options.onExit(null)
		expect(controls().filter((control) => control.t === 'exited')).toEqual([
			{ t: 'exited', id: CHANNEL, code: null, reason: 'closed' },
		])
	})

	it('ignores a second open for the same channel', async () => {
		const { service, spawned } = setup()
		await service.open(open())
		await service.open(open())
		expect(spawned).toHaveLength(1)
	})

	it('kills every PTY on shutdown and says why', async () => {
		const { service, spawned, controls, watchers } = setup()
		await service.open(open())
		await service.open(open({ id: SECOND, userId: 'user-2' }))
		expect(spawned).toHaveLength(2)
		service.shutdown()
		expect(spawned.every((pty) => pty.killed)).toBe(true)
		expect(service.size).toBe(0)
		expect(watchers.size).toBe(0)
		expect(controls().filter((control) => control.t === 'exited')).toEqual([
			{ t: 'exited', id: CHANNEL, code: null, reason: 'daemon stopped' },
			{ t: 'exited', id: SECOND, code: null, reason: 'daemon stopped' },
		])
	})
})

describe('TerminalService lifetime', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('reattaches a new channel to the running shell, replays its output and resizes twice', async () => {
		const { service, spawned, controls, output } = setup()
		await service.open(open())
		const pty = spawned[0]
		pty?.options.onData(bytes('$ echo marker\r\n'))
		pty?.options.onData(bytes('marker\r\n$ '))
		service.detach(CHANNEL)
		expect(pty?.killed).toBe(false)

		await service.open(open({ id: SECOND, cols: 120, rows: 40 }))
		expect(spawned).toHaveLength(1)
		expect(controls().at(-1)).toEqual({ t: 'attach', id: SECOND, kind: 'none', cwd: '/work/tree', target: 'host' })
		expect(output(SECOND)).toEqual(['$ echo marker\r\nmarker\r\n$ '])
		expect(pty?.sizes).toEqual([
			[120, 39],
			[120, 40],
		])

		// Live output follows the replay; the detached channel gets nothing.
		pty?.options.onData(bytes('ls\r\n'))
		expect(output(SECOND).at(-1)).toBe('ls\r\n')
		expect(output(CHANNEL)).toEqual(['$ echo marker\r\n', 'marker\r\n$ '])
	})

	it('sends live output to every attached channel', async () => {
		const { service, spawned, output } = setup()
		await service.open(open())
		await service.open(open({ id: SECOND }))
		spawned[0]?.options.onData(bytes('both'))
		expect(output(CHANNEL)).toEqual(['both'])
		expect(output(SECOND)).toEqual(['both'])
	})

	it('gives each user their own shell on a task', async () => {
		const { service, spawned } = setup()
		await service.open(open())
		await service.open(open({ id: SECOND, userId: 'user-2' }))
		expect(spawned).toHaveLength(2)
	})

	it('arms the idle timer only after the last channel detaches', async () => {
		vi.useFakeTimers()
		const { service, spawned, controls } = setup()
		await service.open(open())
		await service.open(open({ id: SECOND }))

		service.detach(CHANNEL)
		await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
		expect(spawned[0]?.killed).toBe(false)

		service.detach(SECOND)
		await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
		expect(spawned[0]?.killed).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(spawned[0]?.killed).toBe(true)
		expect(service.size).toBe(0)
		// Nobody was attached to hear it.
		expect(controls().filter((control) => control.t === 'exited')).toHaveLength(0)
	})

	it('disarms the idle timer when a channel reattaches', async () => {
		vi.useFakeTimers()
		const { service, spawned } = setup()
		await service.open(open())
		service.detach(CHANNEL)
		await vi.advanceTimersByTimeAsync(IDLE_MS / 2)
		await service.open(open({ id: SECOND }))
		await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
		expect(spawned[0]?.killed).toBe(false)
		expect(service.size).toBe(1)
	})

	it('keeps a detached shell forever when the idle timeout is 0', async () => {
		vi.useFakeTimers()
		const { service, spawned } = setup({ idleTimeoutMs: 0 })
		await service.open(open())
		service.detach(CHANNEL)
		await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
		expect(spawned[0]?.killed).toBe(false)
	})

	it('keeps shells when the relay link drops, and lets clients reattach', async () => {
		vi.useFakeTimers()
		const { service, spawned, controls } = setup()
		await service.open(open())
		await service.open(open({ id: SECOND, userId: 'user-2' }))
		service.detachAll()
		expect(service.attached).toBe(0)
		expect(spawned.some((pty) => pty.killed)).toBe(false)

		await service.open(open({ id: THIRD, attachOnly: true }))
		expect(controls().at(-1)).toMatchObject({ t: 'attach', id: THIRD })
		await vi.advanceTimersByTimeAsync(IDLE_MS)
		// Only the shell nobody came back to idles out.
		expect(spawned.map((pty) => pty.killed)).toEqual([false, true])
	})

	it('refuses an attach-only open when the shell has ended, rather than starting a new one', async () => {
		const { service, spawned, controls } = setup()
		await service.open(open({ attachOnly: true }))
		expect(spawned).toHaveLength(0)
		expect(controls()).toEqual([{ t: 'exited', id: CHANNEL, code: null, reason: 'terminal ended' }])
	})

	it("ends a task's shells when the task is archived", async () => {
		const { service, spawned, controls, archive } = setup({
			tasks: { [TASK]: { sandbox: 'none' }, [OTHER_TASK]: { sandbox: 'none' } },
			sessions: [
				{ id: SESSION, task_id: TASK, host_id: HOST, working_directory: '/work/tree' },
				{
					id: '0193a3d9-0000-7000-8000-000000000003',
					task_id: OTHER_TASK,
					host_id: HOST,
					working_directory: '/work/other',
				},
			],
		})
		await service.open(open())
		await service.open(open({ id: SECOND, taskId: OTHER_TASK, sessionId: '0193a3d9-0000-7000-8000-000000000003' }))
		service.detach(SECOND)
		archive(TASK)
		expect(spawned.map((pty) => pty.killed)).toEqual([true, false])
		expect(controls().at(-1)).toEqual({ t: 'exited', id: CHANNEL, code: null, reason: 'task archived' })
		expect(service.size).toBe(1)

		// An archived task gets no new shell.
		await service.open(open({ id: THIRD }))
		expect(spawned).toHaveLength(2)
		expect(controls().at(-1)).toEqual({ t: 'exited', id: THIRD, code: null, reason: 'task archived' })
	})

	it('restarts the shell for every attached channel and starts replay afresh', async () => {
		const { service, spawned, controls, output } = setup()
		await service.open(open())
		await service.open(open({ id: SECOND }))
		const first = spawned[0]
		first?.options.onData(bytes('old output'))
		service.handle({ t: 'restart', id: SECOND })
		await vi.waitFor(() => expect(spawned).toHaveLength(2))
		expect(first?.killed).toBe(true)
		// The old shell's exit is not the terminal's.
		first?.options.onExit(null)
		expect(controls().filter((control) => control.t === 'exited')).toHaveLength(0)
		const opened = controls().filter((control) => control.t === 'opened')
		expect(opened.slice(-2).map((control) => control.id)).toEqual([CHANNEL, SECOND])

		spawned[1]?.options.onData(bytes('new output'))
		service.detach(CHANNEL)
		await service.open(open({ id: THIRD }))
		expect(output(THIRD)).toEqual(['new output'])
	})

	it('opens a starting shell once for channels that arrive before it is up', async () => {
		const tasks: Record<string, TaskRow> = {}
		const { service, spawned, controls } = setup({ tasks })
		const first = service.open(open())
		const second = service.open(open({ id: SECOND }))
		tasks[TASK] = { sandbox: 'none' }
		await Promise.all([first, second])
		expect(spawned).toHaveLength(1)
		expect(controls().map((control) => [control.t, control.id])).toEqual([
			['opened', CHANNEL],
			['opened', SECOND],
		])
	})

	it('drops a starting shell that was closed while it waited', async () => {
		const tasks: Record<string, TaskRow> = {}
		const { service, spawned } = setup({ tasks })
		const opening = service.open(open())
		service.close(CHANNEL)
		tasks[TASK] = { sandbox: 'none' }
		await opening
		expect(spawned).toHaveLength(0)
		expect(service.size).toBe(0)
	})

	it('replays only the most recent output', async () => {
		const { service, spawned, output } = setup({ replayBytes: 8 })
		await service.open(open())
		spawned[0]?.options.onData(bytes('0123456789'))
		spawned[0]?.options.onData(bytes('abc'))
		service.detach(CHANNEL)
		await service.open(open({ id: SECOND }))
		expect(output(SECOND)).toEqual(['56789abc'])
	})
})

describe('TerminalService environment', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it("gives a Claude session's shell its agent's env plus TERM and COLORTERM", async () => {
		const environment = fakeEnvironment({ account: true })
		const { service, spawned } = setup({
			environment,
			sessions: [
				{
					id: SESSION,
					task_id: TASK,
					host_id: HOST,
					working_directory: '/work/tree',
					coding_agent: 'claude',
					effort: 'max',
				},
			],
		})
		await service.open(open())
		const {
			DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: _secret,
			OLDPWD: _previous,
			...agent
		} = agentEnvironment({
			agent: 'claude',
			kind: 'none',
			inheritedEnv: INHERITED_ENV,
			githubEnv: GITHUB_ENV,
			commitAttributionEnv: COMMIT_ENV,
			claudeOptions: { effortLevel: 'max' },
		})
		const env = spawned[0]?.options.env
		expect(env).toEqual({ ...agent, PWD: '/work/tree', TERM: 'xterm-256color', COLORTERM: 'truecolor' })
		expect(env).toMatchObject({ ...GITHUB_ENV, ...COMMIT_ENV, CLAUDE_CODE_EFFORT_LEVEL: 'max' })
		expect(env).not.toHaveProperty('GH_TOKEN')
		expect(env).not.toHaveProperty('DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY')
		expect(environment.calls).toEqual([`prepare:${SESSION}:host`, `attribution:${SESSION}`])
	})

	it("gives a Codex session's shell the Codex env, without commit attribution", async () => {
		const environment = fakeEnvironment()
		const { service, spawned } = setup({
			environment,
			sessions: [
				{
					id: SESSION,
					task_id: TASK,
					host_id: HOST,
					working_directory: '/work/tree',
					coding_agent: 'codelayer',
				},
			],
		})
		await service.open(open())
		const {
			DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: _secret,
			OLDPWD: _previous,
			...agent
		} = agentEnvironment({ agent: 'codex', kind: 'none', inheritedEnv: INHERITED_ENV, githubEnv: null })
		expect(spawned[0]?.options.env).toEqual({
			...agent,
			PWD: '/work/tree',
			TERM: 'xterm-256color',
			COLORTERM: 'truecolor',
		})
		expect(spawned[0]?.options.env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL')
		expect(spawned[0]?.options.env).toMatchObject({ GH_TOKEN: 'host-token' })
		expect(environment.calls).toEqual([`prepare:${SESSION}:host`])
	})

	it.each([
		['closed', (t: ReturnType<typeof setup>) => t.service.close(CHANNEL)],
		['exits', (t: ReturnType<typeof setup>) => t.spawned[0]?.options.onExit(0)],
		['is archived', (t: ReturnType<typeof setup>) => t.archive(TASK)],
		['is shut down', (t: ReturnType<typeof setup>) => t.service.shutdown()],
	])('releases the GitHub credentials when the shell is %s', async (_, end) => {
		const terminal = setup({ environment: fakeEnvironment({ account: true }) })
		await terminal.service.open(open())
		expect(terminal.environment.held()).toBe(1)
		end(terminal)
		expect(terminal.environment.held()).toBe(0)
		expect(terminal.environment.calls.at(-1)).toBe(`release:${SESSION}`)
	})

	it('releases the GitHub credentials when the shell idles out', async () => {
		vi.useFakeTimers()
		const terminal = setup({ environment: fakeEnvironment({ account: true }) })
		await terminal.service.open(open())
		terminal.service.detach(CHANNEL)
		expect(terminal.environment.held()).toBe(1)
		await vi.advanceTimersByTimeAsync(IDLE_MS)
		expect(terminal.environment.held()).toBe(0)
	})

	it('holds the credentials once per shell, across reattaches and restarts', async () => {
		const terminal = setup({ environment: fakeEnvironment({ account: true }) })
		await terminal.service.open(open())
		terminal.service.detach(CHANNEL)
		await terminal.service.open(open({ id: SECOND }))
		expect(terminal.environment.held()).toBe(1)

		terminal.service.restart(SECOND)
		await vi.waitFor(() => expect(terminal.spawned).toHaveLength(2))
		expect(terminal.environment.held()).toBe(1)
		expect(terminal.environment.calls.filter((call) => call.startsWith('release:'))).toHaveLength(1)
	})

	it("refuses to start a shell when the session's GitHub account can't be put in place", async () => {
		const environment = fakeEnvironment({ fail: new Error('Could not set up the GitHub account octo') })
		const { service, spawned, controls } = setup({ environment })
		await service.open(open())
		expect(spawned).toHaveLength(0)
		expect(controls()).toEqual([
			{ t: 'exited', id: CHANNEL, code: null, reason: 'Could not set up the GitHub account octo' },
		])
		// A failed prepare holds nothing, so there is nothing to release.
		expect(environment.calls).toEqual([`prepare:${SESSION}:host`])
	})

	it('releases the credentials of a shell closed while its environment was being prepared', async () => {
		let ready = () => {}
		const environment = fakeEnvironment({
			account: true,
			prepare: new Promise<void>((resolve) => {
				ready = resolve
			}),
		})
		const { service, spawned } = setup({ environment })
		const opening = service.open(open())
		await vi.waitFor(() => expect(environment.calls).toHaveLength(1))
		service.close(CHANNEL)
		ready()
		await opening
		expect(spawned).toHaveLength(0)
		expect(environment.held()).toBe(0)
	})
})

describe('TerminalService in a VM', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	// A fresh row per test: archiving one changes it in place.
	const vmTask = () => ({ [TASK]: { sandbox: 'vm-task' as const, vm_cpus: 8, vm_memory_gib: 16 } })

	it("says the VM is starting, then runs bash -l in it under a lease with the agent's mounts and env", async () => {
		const terminal = setup({ tasks: vmTask(), environment: fakeEnvironment({ account: true }) })
		await terminal.service.open(open())
		const vm = taskVmName(TASK)
		expect(terminal.controls()).toEqual([
			{ t: 'starting', id: CHANNEL, detail: `Starting VM ${vm}…` },
			{ t: 'opened', id: CHANNEL, kind: 'vm-task', cwd: '/work/tree', target: 'vm' },
		])
		const [pty] = terminal.spawned
		expect(pty?.argv).toEqual([
			'limactl',
			'shell',
			'--workdir=/work/tree',
			vm,
			'--',
			'devflow-exec',
			'pid',
			'env',
			'bash',
			'-l',
		])
		// limactl itself gets the lease's env; the agent's reaches the shell through the VM's env file.
		expect(pty?.options.env).toEqual({ PATH: '/lima/bin', TERM: 'xterm-256color' })
		expect(terminal.vms.leases[0]?.env).toMatchObject({
			...GITHUB_ENV,
			PWD: '/work/tree',
			TERM: 'xterm-256color',
			COLORTERM: 'truecolor',
		})
		// A VM guest keeps its own HOME, as the agent's does.
		expect(terminal.vms.leases[0]?.env).not.toHaveProperty('HOME')
		// The same VM, size and mounts the session's Claude run asks for.
		const [input] = terminal.vms.inputs
		expect(input).toMatchObject({
			scope: 'task',
			taskId: TASK,
			resources: { cpus: 8, memoryGiB: 16 },
			workflowPluginPath: '/plugins/rpi',
		})
		expect(input?.paths).toEqual(
			expect.arrayContaining(['/work/tree', '/plugins/rpi', '/artifacts', GITHUB_ENV.GH_CONFIG_DIR]),
		)
		expect(terminal.vms.calls).toEqual(['paths:claude', 'acquire'])
		expect(terminal.environment.calls[0]).toBe(`prepare:${SESSION}:sandbox`)
	})

	it('uses the shared VM for a task that follows a `vm` host default', async () => {
		const terminal = setup({ tasks: { [TASK]: { sandbox: null } }, hostDefaultSandbox: 'vm' })
		await terminal.service.open(open())
		expect(terminal.vms.inputs[0]?.scope).toBe('shared')
		expect(terminal.controls()[0]).toEqual({ t: 'starting', id: CHANNEL, detail: `Starting VM ${SHARED_VM}…` })
		expect(terminal.controls()[1]).toMatchObject({ t: 'opened', kind: 'vm-shared', target: 'vm' })
	})

	it("asks for a Codex session's VM mounts", async () => {
		const terminal = setup({
			tasks: vmTask(),
			sessions: [
				{
					id: SESSION,
					task_id: TASK,
					host_id: HOST,
					working_directory: '/work/tree',
					coding_agent: 'codelayer',
				},
			],
		})
		await terminal.service.open(open())
		expect(terminal.vms.calls[0]).toBe('paths:codex')
		expect(terminal.vms.inputs[0]?.paths).toEqual(expect.arrayContaining(['/plugins/rpi', '/artifacts']))
	})

	it.each([
		['closed', (t: ReturnType<typeof setup>) => t.service.close(CHANNEL)],
		['exits', (t: ReturnType<typeof setup>) => t.spawned[0]?.options.onExit(0)],
		['is archived', (t: ReturnType<typeof setup>) => t.archive(TASK)],
		['is shut down', (t: ReturnType<typeof setup>) => t.service.shutdown()],
	])('cleans up and releases the VM lease when the shell is %s', async (_, end) => {
		const terminal = setup({ tasks: vmTask(), environment: fakeEnvironment({ account: true }) })
		await terminal.service.open(open())
		expect(terminal.vms.held()).toBe(1)
		end(terminal)
		expect(terminal.vms.held()).toBe(0)
		expect(terminal.vms.calls.slice(-2)).toEqual(['cleanup', 'release'])
		expect(terminal.environment.held()).toBe(0)
	})

	it('releases the VM lease when the shell idles out, and only then', async () => {
		vi.useFakeTimers()
		const terminal = setup({ tasks: vmTask() })
		await terminal.service.open(open())
		terminal.service.detach(CHANNEL)
		await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
		expect(terminal.vms.held()).toBe(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(terminal.vms.held()).toBe(0)
	})

	it('holds one lease per shell: a reattach keeps it, a restart trades it for a new one', async () => {
		const terminal = setup({ tasks: vmTask() })
		await terminal.service.open(open())
		terminal.service.detach(CHANNEL)
		await terminal.service.open(open({ id: SECOND }))
		expect(terminal.vms.leases).toHaveLength(1)

		terminal.service.restart(SECOND)
		expect(terminal.vms.leases[0]?.released).toBe(true)
		await vi.waitFor(() => expect(terminal.spawned).toHaveLength(2))
		expect(terminal.vms.leases).toHaveLength(2)
		expect(terminal.vms.held()).toBe(1)
		expect(terminal.controls().filter((control) => control.t === 'starting')).toHaveLength(2)
	})

	it("ends with VmBusyError's message, and holds nothing", async () => {
		const busy = new VmBusyError(
			`VM ${taskVmName(TASK)} does not mount /elsewhere and other sessions are using it; retry once they finish`,
		)
		const terminal = setup({
			tasks: vmTask(),
			vms: fakeVms({ fail: busy }),
			environment: fakeEnvironment({ account: true }),
		})
		await terminal.service.open(open())
		expect(terminal.spawned).toHaveLength(0)
		expect(terminal.controls()).toEqual([
			{ t: 'starting', id: CHANNEL, detail: `Starting VM ${taskVmName(TASK)}…` },
			{ t: 'exited', id: CHANNEL, code: null, reason: busy.message },
		])
		expect(terminal.environment.held()).toBe(0)
		expect(terminal.service.size).toBe(0)
	})

	it('releases the lease of a shell closed while its VM was starting', async () => {
		let ready = () => {}
		const vms = fakeVms({
			acquire: new Promise<void>((resolve) => {
				ready = resolve
			}),
		})
		const terminal = setup({ tasks: vmTask(), vms })
		const opening = terminal.service.open(open())
		await vi.waitFor(() => expect(vms.inputs).toHaveLength(1))
		terminal.service.close(CHANNEL)
		ready()
		await opening
		expect(terminal.spawned).toHaveLength(0)
		expect(vms.leases).toHaveLength(1)
		expect(vms.held()).toBe(0)
	})

	it('tells a channel that attaches while the VM starts, then opens the shell for both', async () => {
		let ready = () => {}
		const vms = fakeVms({
			acquire: new Promise<void>((resolve) => {
				ready = resolve
			}),
		})
		const terminal = setup({ tasks: vmTask(), vms })
		const opening = terminal.service.open(open())
		await vi.waitFor(() => expect(vms.inputs).toHaveLength(1))
		await terminal.service.open(open({ id: SECOND }))
		ready()
		await opening
		const detail = `Starting VM ${taskVmName(TASK)}…`
		expect(terminal.controls()).toEqual([
			{ t: 'starting', id: CHANNEL, detail },
			{ t: 'starting', id: SECOND, detail },
			{ t: 'opened', id: CHANNEL, kind: 'vm-task', cwd: '/work/tree', target: 'vm' },
			{ t: 'opened', id: SECOND, kind: 'vm-task', cwd: '/work/tree', target: 'vm' },
		])
		expect(vms.leases).toHaveLength(1)
	})

	it('cleans up and releases the lease when the shell cannot start', async () => {
		const terminal = setup({ tasks: vmTask(), fail: new Error('ENOENT: limactl') })
		await terminal.service.open(open())
		expect(terminal.controls().at(-1)).toMatchObject({
			t: 'exited',
			reason: 'could not start the shell: ENOENT: limactl',
		})
		expect(terminal.vms.calls.slice(-2)).toEqual(['cleanup', 'release'])
		expect(terminal.vms.held()).toBe(0)
	})
})

describe('TerminalService in Docker', () => {
	const dockerTask = () => ({ [TASK]: { sandbox: 'docker' as const } })
	const claudeSession = (overrides: Partial<SessionRow> = {}): SessionRow[] => [
		{
			id: SESSION,
			task_id: TASK,
			host_id: HOST,
			working_directory: '/work/tree',
			coding_agent: 'claude',
			...overrides,
		},
	]
	const execArgv = (container: string) => [
		'docker',
		'exec',
		'-it',
		'-e',
		'TERM',
		'-e',
		'COLORTERM',
		'--user',
		dockerUser(),
		'--workdir',
		'/work/tree',
		container,
		'bash',
		'-l',
	]

	it("joins the selected session's running agent container, even when another is newer", async () => {
		const docker = fakeDocker({
			containers: [
				{ id: 'newer-run', sessionId: '0193a3d9-0000-7000-8000-00000000000a' },
				{ id: 'this-session', sessionId: SESSION },
			],
		})
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession(), docker })
		await terminal.service.open(open())
		expect(terminal.spawned[0]?.argv).toEqual(execArgv('this-session'))
		// `docker exec` inherits the container's env; the CLI only carries the terminal variables.
		expect(terminal.spawned[0]?.options.env).toMatchObject({ TERM: 'xterm-256color', COLORTERM: 'truecolor' })
		expect(terminal.spawned[0]?.options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
		expect(terminal.controls()).toEqual([
			{ t: 'opened', id: CHANNEL, kind: 'docker', cwd: '/work/tree', target: 'agent container' },
		])
		// Only the task's running agent containers are asked about, and the agent's mounts aren't needed.
		expect(docker.calls[0]).toEqual([
			'ps',
			'--filter',
			`label=${AGENT_CONTAINER_LABEL}`,
			'--filter',
			`label=devflow.task=${TASK}`,
			'--format',
			'{{.ID}}\t{{.Label "devflow.session"}}',
		])
		expect(docker.mountInputs).toHaveLength(0)
	})

	it("otherwise joins the task's most recently started agent container", async () => {
		const docker = fakeDocker({
			containers: [
				{ id: 'newest', sessionId: '0193a3d9-0000-7000-8000-00000000000a' },
				{ id: 'older', sessionId: '0193a3d9-0000-7000-8000-00000000000b' },
			],
		})
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession(), docker })
		await terminal.service.open(open())
		expect(terminal.spawned[0]?.argv).toEqual(execArgv('newest'))
	})

	it("starts a fresh container from the agent's spec when no run is live", async () => {
		const environment = fakeEnvironment({ account: true })
		const docker = fakeDocker()
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession({ effort: 'max' }), environment, docker })
		await terminal.service.open(open())
		const [pty] = terminal.spawned
		const argv = pty?.argv ?? []
		const name = argv[argv.indexOf('--name') + 1] ?? ''
		expect(name).toMatch(new RegExp(`^devflow-term-${TASK.replace(/-/g, '').slice(-12)}-[0-9a-f]{8}$`))
		expect(terminal.controls()).toEqual([
			{ t: 'opened', id: CHANNEL, kind: 'docker', cwd: '/work/tree', target: 'fresh container (agent idle)' },
		])
		expect(docker.mountInputs).toEqual([
			{ taskId: TASK, sessionId: SESSION, cwd: '/work/tree', githubEnv: GITHUB_ENV },
		])

		// The agent's env (Docker allowlist, its config HOME, the session's GitHub account) plus the terminal's.
		const agentEnv = agentEnvironment({
			agent: 'claude',
			kind: 'docker',
			inheritedEnv: INHERITED_ENV,
			githubEnv: GITHUB_ENV,
			commitAttributionEnv: COMMIT_ENV,
			claudeOptions: { effortLevel: 'max' },
		})
		const envKeys = [...Object.keys(agentEnv), 'PWD', 'TERM', 'COLORTERM']
		// What the agent's own run of the session would be started with, running `bash -l`.
		const agentArgv = [
			'docker',
			...dockerRunArgs({
				name: 'devflow-agent-0123456789ab',
				labels: agentContainerLabels({ taskId: TASK, sessionId: SESSION }),
				tty: false,
				cwd: '/work/tree',
				mounts: docker.mounts,
				envKeys,
				command: ['bash', '-l'],
			}),
		]
		/** The argv without the name and labels, with a TTY or not. */
		const spec = (args: readonly string[], tty: string) => {
			const out: string[] = []
			for (let i = 0; i < args.length; i++) {
				if (args[i] === '--name' || args[i] === '--label') i++
				else out.push(args[i] === tty ? '<tty>' : (args[i] ?? ''))
			}
			return out
		}
		expect(spec(argv, '-it')).toEqual(spec(agentArgv, '-i'))
		expect(argv.join(' ')).toContain(`--label ${TERMINAL_CONTAINER_LABEL}`)
		expect(argv).not.toContain(AGENT_CONTAINER_LABEL)
		expect(argv.slice(1, 3)).toEqual(['run', '--rm'])
		expect(argv).toContain('-it')
		expect(argv).toEqual(expect.arrayContaining(docker.mounts.map((mount) => `${mount}:${mount}`)))

		// Values reach the container through the CLI's env, never its argv.
		expect(pty?.options.env).toMatchObject({
			...GITHUB_ENV,
			TERM: 'xterm-256color',
			CLAUDE_CODE_EFFORT_LEVEL: 'max',
		})
		expect(argv.filter((arg) => arg.includes('='))).toEqual([TERMINAL_CONTAINER_LABEL])
		expect(pty?.options.env).not.toHaveProperty('DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY')
		expect(environment.calls[0]).toBe(`prepare:${SESSION}:sandbox`)
	})

	it.each([
		['closed', (t: ReturnType<typeof setup>) => t.service.close(CHANNEL)],
		['exits', (t: ReturnType<typeof setup>) => t.spawned[0]?.options.onExit(0)],
		['is shut down', (t: ReturnType<typeof setup>) => t.service.shutdown()],
	])('removes the fresh container when the shell is %s', async (_, end) => {
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession() })
		await terminal.service.open(open())
		const argv = terminal.spawned[0]?.argv ?? []
		const name = argv[argv.indexOf('--name') + 1]
		end(terminal)
		expect(terminal.docker.calls.at(-1)).toEqual(['rm', '-f', name])
	})

	it('says `agent run ended` when the shell exits because the agent container went away', async () => {
		const docker = fakeDocker({ containers: [{ id: 'agent-run', sessionId: SESSION }], running: false })
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession(), docker })
		await terminal.service.open(open())
		terminal.spawned[0]?.options.onExit(137)
		await vi.waitFor(() =>
			expect(terminal.controls().at(-1)).toEqual({
				t: 'exited',
				id: CHANNEL,
				code: 137,
				reason: 'agent run ended',
			}),
		)
		expect(docker.calls.at(-1)).toEqual(['inspect', '--format', '{{.State.Running}}', 'agent-run'])
		expect(terminal.service.size).toBe(0)
	})

	it('says the shell exited when the agent container still runs', async () => {
		const docker = fakeDocker({ containers: [{ id: 'agent-run', sessionId: SESSION }], running: true })
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession(), docker })
		await terminal.service.open(open())
		terminal.spawned[0]?.options.onExit(0)
		await vi.waitFor(() =>
			expect(terminal.controls().at(-1)).toEqual({ t: 'exited', id: CHANNEL, code: 0, reason: 'shell exited' }),
		)
	})

	it('keeps a restarted shell when the old one exits while its container is checked', async () => {
		const docker = fakeDocker({ containers: [{ id: 'agent-run', sessionId: SESSION }], running: false })
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession(), docker })
		await terminal.service.open(open())
		terminal.spawned[0]?.options.onExit(137)
		terminal.service.restart(CHANNEL)
		await vi.waitFor(() => expect(terminal.spawned).toHaveLength(2))
		expect(terminal.controls().filter((control) => control.t === 'exited')).toHaveLength(0)
		expect(terminal.service.size).toBe(1)
	})

	it('ends with why docker could not be asked, and holds nothing', async () => {
		const environment = fakeEnvironment({ account: true })
		const docker = fakeDocker({ psFailure: 'Cannot connect to the Docker daemon' })
		const terminal = setup({ tasks: dockerTask(), sessions: claudeSession(), docker, environment })
		await terminal.service.open(open())
		expect(terminal.spawned).toHaveLength(0)
		expect(terminal.controls()).toEqual([
			{
				t: 'exited',
				id: CHANNEL,
				code: null,
				reason: "Could not list the task's agent containers: Cannot connect to the Docker daemon",
			},
		])
		expect(environment.held()).toBe(0)
	})

	it("runs a Codex session's shell on the host, where its agent runs", async () => {
		const docker = fakeDocker()
		const terminal = setup({
			tasks: dockerTask(),
			sessions: [
				{
					id: SESSION,
					task_id: TASK,
					host_id: HOST,
					working_directory: '/work/tree',
					coding_agent: 'codelayer',
				},
			],
			docker,
		})
		await terminal.service.open(open())
		expect(terminal.spawned[0]?.argv).toEqual(['/bin/zsh', '-l'])
		expect(terminal.controls()[0]).toMatchObject({ t: 'opened', kind: 'docker', target: 'host' })
		expect(docker.calls).toEqual([])
	})

	it('names terminal containers after the task', () => {
		expect(terminalContainerName(TASK, 'abcd1234')).toBe('devflow-term-000000000001-abcd1234')
	})
})

describe('terminal idle timeout', () => {
	it('reads DEVFLOW_TERMINAL_IDLE_MINUTES, defaulting to 30 minutes', () => {
		expect(terminalIdleTimeoutMs({})).toBe(30 * 60_000)
		expect(terminalIdleTimeoutMs({ DEVFLOW_TERMINAL_IDLE_MINUTES: '5' })).toBe(5 * 60_000)
		expect(terminalIdleTimeoutMs({ DEVFLOW_TERMINAL_IDLE_MINUTES: '0' })).toBe(0)
		expect(terminalIdleTimeoutMs({ DEVFLOW_TERMINAL_IDLE_MINUTES: 'soon' })).toBe(30 * 60_000)
		expect(terminalIdleTimeoutMs({ DEVFLOW_TERMINAL_IDLE_MINUTES: '-1' })).toBe(30 * 60_000)
	})
})

describe('terminal commands', () => {
	it("strips devflow secrets from the agent's environment and adds the terminal variables", () => {
		expect(
			terminalEnvironment(
				{
					PATH: '/bin',
					DEVFLOW_DATABASE_URL: 'postgres://x',
					DEVFLOW_HOME: '/d',
					PWD: '/daemon',
					OLDPWD: '/before',
				},
				'/w',
			),
		).toEqual({ PATH: '/bin', DEVFLOW_HOME: '/d', PWD: '/w', TERM: 'xterm-256color', COLORTERM: 'truecolor' })
	})

	it('falls back to bash without an absolute SHELL', () => {
		const command = resolveTerminalCommand({ kind: 'none', cwd: '/w', env: { SHELL: 'zsh' } })
		expect(command).toMatchObject({ ok: true, argv: ['/bin/bash', '-l'], cwd: '/w', target: 'host' })
	})

	it('expands home-relative working directories', () => {
		expect(expandWorkingDirectory('~', '/home/u')).toBe('/home/u')
		expect(expandWorkingDirectory('~/w', '/home/u')).toBe('/home/u/w')
		expect(expandWorkingDirectory('/abs', '/home/u')).toBe('/abs')
	})

	it('dials the relay over ws(s) on the sync origin', () => {
		expect(terminalDaemonUrl('https://sync.devflow.localhost:47443')).toBe(
			'wss://sync.devflow.localhost:47443/terminals/daemon',
		)
		expect(terminalDaemonUrl('http://localhost:47101/')).toBe('ws://localhost:47101/terminals/daemon')
	})
})
