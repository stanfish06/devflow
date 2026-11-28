import { decodeChannelFrame, type HostControl, type HostOpen } from '@devflow/schemas/zod/terminal/protocol'
import { describe, expect, it } from 'vitest'

import type { Pty, PtySpawner, PtySpawnOptions } from '@/devflow/terminal/pty'
import {
	expandWorkingDirectory,
	hostShellEnvironment,
	resolveTerminalCommand,
} from '@/devflow/terminal/terminal-command'
import { terminalDaemonUrl } from '@/devflow/terminal/terminal-link'
import { type TerminalOutbound, TerminalService, type TerminalSources } from '@/devflow/terminal/terminal-service'

const HOST = 'host-1'
const TASK = '0193a3d9-0000-7000-8000-000000000001'
const OTHER_TASK = '0193a3d9-0000-7000-8000-000000000009'
const SESSION = '0193a3d9-0000-7000-8000-000000000002'
const CHANNEL = '0123456789abcdef0123456789abcdef'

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

type SessionRow = NonNullable<ReturnType<TerminalSources['sessions']['get']>>
type TaskRow = NonNullable<ReturnType<TerminalSources['tasks']['get']>>

function setup(
	options: {
		sessions?: SessionRow[]
		tasks?: Record<string, TaskRow>
		fail?: Error
		hostDefaultSandbox?: string
	} = {},
) {
	const sessions = options.sessions ?? [
		{ id: SESSION, task_id: TASK, host_id: HOST, working_directory: '/work/tree' },
	]
	const tasks = options.tasks ?? { [TASK]: { sandbox: 'none' } }
	const sent: TerminalOutbound[] = []
	const { spawner, spawned } = fakeSpawner(options.fail)
	const service = new TerminalService({
		collections: {
			sessions: { get: (id) => sessions.find((session) => session.id === id) },
			tasks: { get: (id) => tasks[id] },
		},
		hostId: HOST,
		spawner,
		send: (frame) => sent.push(frame),
		inheritedEnv: {
			PATH: '/usr/bin',
			SHELL: '/bin/zsh',
			DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: 'secret',
			HOME: '/home/u',
		},
		hostDefaultSandbox: options.hostDefaultSandbox ?? 'none',
		homeDirectory: '/home/u',
		taskSyncTimeoutMs: 50,
	})
	const controls = () => sent.filter((frame): frame is HostControl => !(frame instanceof Uint8Array))
	const frames = () => sent.filter((frame): frame is Uint8Array => frame instanceof Uint8Array)
	return { service, spawned, sent, controls, frames }
}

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

	it.each(['docker', 'vm-shared', 'vm-task'] as const)(
		'answers unsupported sandbox for a %s task',
		async (sandbox) => {
			const { service, spawned, controls } = setup({ tasks: { [TASK]: { sandbox } } })
			await service.open(open())
			expect(spawned).toHaveLength(0)
			expect(controls()).toEqual([{ t: 'exited', id: CHANNEL, code: null, reason: 'unsupported sandbox' }])
		},
	)

	it('follows the host default for a task without its own sandbox', async () => {
		const { service, controls } = setup({ tasks: { [TASK]: { sandbox: null } }, hostDefaultSandbox: 'docker' })
		await service.open(open())
		expect(controls()[0]).toMatchObject({ t: 'exited', reason: 'unsupported sandbox' })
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

	it('kills the PTY on close without telling the relay, which already forgot the channel', async () => {
		const { service, spawned, controls } = setup()
		await service.open(open())
		service.handle({ t: 'close', id: CHANNEL })
		expect(spawned[0]?.killed).toBe(true)
		spawned[0]?.options.onExit(null)
		expect(controls().filter((control) => control.t === 'exited')).toHaveLength(0)
	})

	it('ignores a second open for the same channel', async () => {
		const { service, spawned } = setup()
		await service.open(open())
		await service.open(open())
		expect(spawned).toHaveLength(1)
	})

	it('kills every PTY on shutdown and says why', async () => {
		const { service, spawned, controls } = setup({
			sessions: [{ id: SESSION, task_id: TASK, host_id: HOST, working_directory: '/work/tree' }],
		})
		await service.open(open())
		await service.open(open({ id: 'fedcba9876543210fedcba9876543210' }))
		service.shutdown()
		expect(spawned.every((pty) => pty.killed)).toBe(true)
		expect(controls().filter((control) => control.t === 'exited')).toEqual([
			{ t: 'exited', id: CHANNEL, code: null, reason: 'daemon stopped' },
			{ t: 'exited', id: 'fedcba9876543210fedcba9876543210', code: null, reason: 'daemon stopped' },
		])
	})
})

describe('terminal commands', () => {
	it('strips devflow secrets from the host environment and adds the terminal variables', () => {
		expect(
			hostShellEnvironment(
				{
					PATH: '/bin',
					DEVFLOW_DATABASE_URL: 'postgres://x',
					DEVFLOW_HOME: '/d',
					GONE: undefined,
					PWD: '/daemon',
					OLDPWD: '/before',
				},
				'/w',
			),
		).toEqual({ PATH: '/bin', DEVFLOW_HOME: '/d', PWD: '/w', TERM: 'xterm-256color', COLORTERM: 'truecolor' })
	})

	it('falls back to bash without an absolute SHELL', () => {
		const command = resolveTerminalCommand({
			kind: 'none',
			workingDirectory: '/w',
			inheritedEnv: { SHELL: 'zsh' },
		})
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
