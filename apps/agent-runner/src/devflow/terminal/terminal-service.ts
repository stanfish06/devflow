import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'
import {
	encodeChannelFrame,
	type HostControl,
	type HostOpen,
	type ServerControl,
} from '@devflow/schemas/zod/terminal/protocol'

import logger from '@/logger'

import { isVmSandbox, sessionSandbox, waitForTaskSandbox } from '../agent-sandbox'
import { vmNameFor } from '../vm-sandbox'
import type { Pty, PtySpawner } from './pty'
import { RingBuffer } from './ring-buffer'
import {
	acquireTerminalVm,
	AGENT_RUN_ENDED,
	chooseTerminalContainer,
	daemonTerminalDockerSources,
	daemonTerminalVmSources,
	expandWorkingDirectory,
	type ResolvedTerminalCommand,
	resolveTerminalCommand,
	type TerminalContainer,
	type TerminalDockerSources,
	type TerminalVmLease,
	type TerminalVmSources,
} from './terminal-command'
import { type PreparedTerminalEnvironment, prepareTerminalEnvironment, type TerminalEnvSources } from './terminal-env'

/** The rows the service reads from the daemon's host-scoped collections. */
export interface TerminalSources {
	readonly sessions: {
		get(id: string):
			| {
					readonly id: string
					readonly task_id: string | null
					readonly host_id: string
					readonly working_directory: string
					/** Which agent's env the shell gets: 'codelayer' is Codex, anything else Claude. */
					readonly coding_agent?: string | null
					readonly effort?: string | null
			  }
			| undefined
	}
	readonly tasks: {
		get(id: string):
			| {
					readonly sandbox?: TaskSandbox | null
					readonly vm_cpus?: number | null
					readonly vm_memory_gib?: number | null
					readonly archived?: boolean
			  }
			| undefined
		subscribeChanges(
			callback: (
				changes: ReadonlyArray<{ readonly value: { readonly id: string; readonly archived: boolean } }>,
			) => void,
			options: { includeInitialState: boolean },
		): { unsubscribe(): void }
	}
}

/** A control frame for the relay, or an encoded `[channel id][bytes]` frame. */
export type TerminalOutbound = HostControl | Uint8Array

export interface TerminalServiceDeps {
	readonly collections: TerminalSources
	readonly hostId: string
	readonly spawner: PtySpawner
	readonly send: (frame: TerminalOutbound) => void
	/** The session's GitHub credentials and commit attribution, for the agent's env. */
	readonly environment: TerminalEnvSources
	/** Where a VM task's shell gets its VM; defaults to the daemon's VM manager. */
	readonly vms?: TerminalVmSources
	/** Where a Docker task's shell finds its container; defaults to the host's docker CLI. */
	readonly docker?: TerminalDockerSources
	/** The daemon's environment; defaults to `process.env`. */
	readonly inheritedEnv?: Readonly<Record<string, string | undefined>>
	/** The host's DEVFLOW_AGENT_SANDBOX, for a task without its own sandbox. */
	readonly hostDefaultSandbox?: string
	readonly homeDirectory?: string
	/** How long to wait for a task row that hasn't synced yet. */
	readonly taskSyncTimeoutMs?: number
	/** How long a shell with no client attached lives on; 0 keeps it until something else ends it. */
	readonly idleTimeoutMs?: number
	/** How much recent output is replayed to a client that attaches; defaults to 1 MiB. */
	readonly replayBytes?: number
}

/** Why a terminal ended, as each attached client is told. */
export const TERMINAL_END = {
	closed: 'closed',
	idle: 'idle',
	archived: 'task archived',
	stopped: 'daemon stopped',
	gone: 'terminal ended',
	agentRunEnded: AGENT_RUN_ENDED,
} as const

const DEFAULT_IDLE_MINUTES = 30

/** DEVFLOW_TERMINAL_IDLE_MINUTES (default 30; 0 disables) as milliseconds. */
export function terminalIdleTimeoutMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
	const raw = env.DEVFLOW_TERMINAL_IDLE_MINUTES?.trim()
	const minutes = raw ? Number(raw) : DEFAULT_IDLE_MINUTES
	return Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : DEFAULT_IDLE_MINUTES * 60_000
}

type Opened = Omit<Extract<ServerControl, { t: 'opened' }>, 't'>

/**
 * One shell for one user on one task. Any number of channels (client sockets, through the relay)
 * attach to it; it outlives them all until the idle timer ends it.
 */
interface TerminalEntry {
	readonly key: string
	readonly taskId: string
	readonly userId: string
	/** The session the shell is started for: the one the latest client asked from. */
	sessionId: string
	/** Null while the shell is starting (or restarting). */
	pty: Pty | null
	/** The shell's env, and its hold on the session's GitHub credentials; released when the shell ends. */
	environment: PreparedTerminalEnvironment | null
	/** A VM task's hold on its VM, so it never idle-stops under the shell; released when the shell ends. */
	lease: TerminalVmLease | null
	/** Removes what starting the shell staged on the host (a VM's env file, a fresh container). */
	cleanup: (() => void) | null
	/** What the shell is waiting on before it can start (a VM booting), for channels that attach meanwhile. */
	starting: string | null
	opened: Opened | null
	/** Replayed to each channel that attaches. */
	readonly output: RingBuffer
	/** Attached channel ids. */
	readonly channels: Set<string>
	cols: number
	rows: number
	/** Armed while no channel is attached. */
	idleTimer?: ReturnType<typeof setTimeout>
	/** Bumped by every start, so a start that a restart or an end overtook drops its result. */
	generation: number
	ended: boolean
}

/** Anything that holds a prepared environment: an entry, or a start that lost its entry. */
interface TerminalEnvironmentHolder {
	readonly taskId: string
	environment: PreparedTerminalEnvironment | null
}

const entryKey = (taskId: string, userId: string) => `${taskId}:${userId}`
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The daemon's terminals: one PTY per (task, user), which the relay's channels attach to and detach
 * from. Before it starts a shell it repeats a cheaper version of the relay's check: the session must
 * be in this host's own sessions collection and belong to the requested task.
 *
 * A shell ends when its user closes or restarts it, when it exits, when no channel has been attached
 * for the idle timeout, when its task is archived, or when the daemon stops. Each attached channel
 * is told why with `exited`.
 *
 * A VM task's shell holds a lease on its VM from before it starts until it ends, so the VM is woken
 * for it (channels hear `starting` meanwhile) and is never idle-stopped under it.
 *
 * A Docker task's shell joins the agent's running container with `docker exec`, or starts a fresh
 * container from the agent's spec when no run is live (removed when the shell ends). A shell in the
 * agent's container ends with `agent run ended` when that container goes away under it.
 */
export class TerminalService {
	private readonly entries = new Map<string, TerminalEntry>()
	private readonly channels = new Map<string, TerminalEntry>()
	private readonly idleTimeoutMs: number
	private readonly archiveWatch: { unsubscribe(): void }
	private readonly vms: TerminalVmSources
	private readonly docker: TerminalDockerSources

	constructor(private readonly deps: TerminalServiceDeps) {
		this.idleTimeoutMs = deps.idleTimeoutMs ?? terminalIdleTimeoutMs()
		this.vms = deps.vms ?? daemonTerminalVmSources(deps.homeDirectory)
		this.docker = deps.docker ?? daemonTerminalDockerSources(deps.homeDirectory)
		this.archiveWatch = deps.collections.tasks.subscribeChanges(
			(changes) => {
				for (const { value } of changes) if (value.archived) this.endTask(value.id, TERMINAL_END.archived)
			},
			{ includeInitialState: false },
		)
	}

	async open(message: HostOpen): Promise<void> {
		const { id } = message
		if (this.channels.has(id)) return
		const session = this.deps.collections.sessions.get(message.sessionId)
		if (!session || session.host_id !== this.deps.hostId || session.task_id !== message.taskId) {
			this.refuse(id, 'session not found on this host')
			return
		}

		const existing = this.entries.get(entryKey(message.taskId, message.userId))
		if (existing) {
			existing.sessionId = message.sessionId
			this.attach(existing, id, message.cols, message.rows)
			return
		}
		if (message.attachOnly) {
			this.refuse(id, TERMINAL_END.gone)
			return
		}

		const entry: TerminalEntry = {
			key: entryKey(message.taskId, message.userId),
			taskId: message.taskId,
			userId: message.userId,
			sessionId: message.sessionId,
			pty: null,
			environment: null,
			lease: null,
			cleanup: null,
			starting: null,
			opened: null,
			output: new RingBuffer(this.deps.replayBytes),
			channels: new Set(),
			cols: message.cols,
			rows: message.rows,
			generation: 0,
			ended: false,
		}
		this.entries.set(entry.key, entry)
		this.attach(entry, id, message.cols, message.rows)
		await this.start(entry)
	}

	write(id: string, bytes: Uint8Array): void {
		this.channels.get(id)?.pty?.write(bytes)
	}

	resize(id: string, cols: number, rows: number): void {
		const entry = this.channels.get(id)
		if (!entry) return
		entry.cols = cols
		entry.rows = rows
		entry.pty?.resize(cols, rows)
	}

	/** The channel's socket went away: keep its shell, and arm the idle timer if nobody is left. */
	detach(id: string): void {
		const entry = this.channels.get(id)
		if (!entry) return
		this.channels.delete(id)
		entry.channels.delete(id)
		if (entry.channels.size === 0) this.armIdle(entry)
	}

	/** Every channel went away at once (the relay socket dropped); the shells keep running. */
	detachAll(): void {
		for (const id of [...this.channels.keys()]) this.detach(id)
	}

	/** End the channel's shell for every client attached to it. */
	close(id: string): void {
		const entry = this.channels.get(id)
		if (entry) this.end(entry, TERMINAL_END.closed, null)
	}

	/** End the channel's shell and start a fresh one, keeping every attached channel. */
	restart(id: string): void {
		const entry = this.channels.get(id)
		if (!entry) return
		const pty = entry.pty
		entry.pty = null
		entry.opened = null
		entry.starting = null
		pty?.kill()
		this.releaseSandbox(entry)
		this.releaseEnvironment(entry)
		logger.info({ taskId: entry.taskId }, 'Task terminal restarting')
		void this.start(entry)
	}

	/** End every shell, telling each client why. Called when the daemon stops. */
	shutdown(): void {
		this.archiveWatch.unsubscribe()
		for (const entry of [...this.entries.values()]) this.end(entry, TERMINAL_END.stopped, null)
	}

	/** Run one control frame from the relay. */
	handle(control: HostControl): void {
		switch (control.t) {
			case 'open':
				void this.open(control).catch((error: unknown) => {
					logger.error({ error }, 'Task terminal open failed')
					const entry = this.channels.get(control.id)
					if (entry) this.end(entry, 'could not open the terminal', null)
					else this.refuse(control.id, 'could not open the terminal')
				})
				return
			case 'resize':
				this.resize(control.id, control.cols, control.rows)
				return
			case 'detach':
				this.detach(control.id)
				return
			case 'close':
				this.close(control.id)
				return
			case 'restart':
				this.restart(control.id)
				return
			case 'starting':
			case 'opened':
			case 'attach':
			case 'exited':
				return
		}
	}

	/** How many shells are running or starting. */
	get size(): number {
		return this.entries.size
	}

	/** How many channels are attached, across every shell. */
	get attached(): number {
		return this.channels.size
	}

	private refuse(id: string, reason: string): void {
		this.deps.send({ t: 'exited', id, code: null, reason })
	}

	private broadcast(entry: TerminalEntry, control: Opened & { t: 'opened' | 'attach' }): void {
		for (const id of entry.channels) this.deps.send({ ...control, id })
	}

	private attach(entry: TerminalEntry, id: string, cols: number, rows: number): void {
		if (entry.idleTimer) clearTimeout(entry.idleTimer)
		entry.idleTimer = undefined
		entry.channels.add(id)
		this.channels.set(id, entry)
		entry.cols = cols
		entry.rows = rows
		// Still starting: `opened` reaches this channel with everyone else's.
		const { pty, opened } = entry
		if (!pty || !opened) {
			if (entry.starting) this.deps.send({ t: 'starting', id, detail: entry.starting })
			return
		}
		this.deps.send({ t: 'attach', id, ...opened })
		if (entry.output.length > 0) this.deps.send(encodeChannelFrame(id, entry.output.snapshot()))
		// Two size changes, so the program gets SIGWINCH even at an unchanged size and redraws.
		pty.resize(cols, rows > 1 ? rows - 1 : rows + 1)
		pty.resize(cols, rows)
		logger.info({ taskId: entry.taskId, channels: entry.channels.size }, 'Task terminal reattached')
	}

	private armIdle(entry: TerminalEntry): void {
		if (entry.idleTimer || this.idleTimeoutMs <= 0 || entry.ended) return
		entry.idleTimer = setTimeout(() => {
			entry.idleTimer = undefined
			if (entry.channels.size === 0) this.end(entry, TERMINAL_END.idle, null)
		}, this.idleTimeoutMs)
		entry.idleTimer.unref?.()
	}

	private endTask(taskId: string, reason: string): void {
		for (const entry of [...this.entries.values()]) if (entry.taskId === taskId) this.end(entry, reason, null)
	}

	/** Forget the shell, tell every attached channel why it ended, and kill its process. */
	private end(entry: TerminalEntry, reason: string, code: number | null): void {
		if (entry.ended) return
		entry.ended = true
		entry.generation++
		if (entry.idleTimer) clearTimeout(entry.idleTimer)
		entry.idleTimer = undefined
		if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
		for (const id of entry.channels) {
			this.channels.delete(id)
			this.deps.send({ t: 'exited', id, code, reason })
		}
		entry.channels.clear()
		entry.output.clear()
		const pty = entry.pty
		entry.pty = null
		entry.starting = null
		pty?.kill()
		this.releaseSandbox(entry)
		this.releaseEnvironment(entry)
		logger.info({ taskId: entry.taskId, reason }, 'Task terminal ended')
	}

	/** Remove what the shell staged on the host, then let its VM idle-stop again (or be deleted). */
	private releaseSandbox(entry: TerminalEntry): void {
		const { cleanup, lease } = entry
		entry.cleanup = null
		entry.lease = null
		try {
			cleanup?.()
		} catch (error) {
			logger.warn({ error, taskId: entry.taskId }, 'Could not clean up after a task terminal')
		}
		if (lease) {
			lease.release()
			logger.info({ taskId: entry.taskId, vm: lease.name }, 'Task terminal released its VM')
		}
	}

	/** Drop the shell's hold on its session's GitHub credentials. */
	private releaseEnvironment(entry: TerminalEnvironmentHolder): void {
		const environment = entry.environment
		entry.environment = null
		environment
			?.release()
			.catch((error: unknown) =>
				logger.warn({ error, taskId: entry.taskId }, 'Could not release a task terminal environment'),
			)
	}

	/** Start (or restart) the entry's shell, then tell every attached channel it opened. */
	private async start(entry: TerminalEntry): Promise<void> {
		const generation = ++entry.generation
		const current = () => !entry.ended && entry.generation === generation
		const session = this.deps.collections.sessions.get(entry.sessionId)
		if (!session || session.host_id !== this.deps.hostId || session.task_id !== entry.taskId) {
			this.end(entry, 'session not found on this host', null)
			return
		}

		let kind: TaskSandbox
		let task: Awaited<ReturnType<typeof waitForTaskSandbox>>
		try {
			task = await waitForTaskSandbox(
				(taskId) => this.deps.collections.tasks.get(taskId),
				entry.taskId,
				this.deps.taskSyncTimeoutMs,
			)
			kind = sessionSandbox(task, this.deps.hostDefaultSandbox ?? process.env.DEVFLOW_AGENT_SANDBOX)
		} catch (error) {
			if (current()) this.end(entry, errorMessage(error), null)
			return
		}
		// Closed, ended or restarted while waiting.
		if (!current()) return
		if (this.deps.collections.tasks.get(entry.taskId)?.archived) {
			this.end(entry, TERMINAL_END.archived, null)
			return
		}

		const cwd = expandWorkingDirectory(session.working_directory, this.deps.homeDirectory)
		let environment: PreparedTerminalEnvironment
		try {
			environment = await prepareTerminalEnvironment(this.deps.environment, {
				session,
				kind,
				cwd,
				inheritedEnv: this.deps.inheritedEnv ?? process.env,
			})
		} catch (error) {
			logger.warn({ error, taskId: entry.taskId }, 'Could not prepare a task terminal environment')
			if (current()) this.end(entry, errorMessage(error), null)
			return
		}
		// Closed, ended or restarted while preparing: this start's credentials are nobody's.
		if (!current()) {
			this.releaseEnvironment({ taskId: entry.taskId, environment })
			return
		}
		entry.environment = environment

		// A VM task's shell runs in its VM: wake it and hold it for as long as the shell lives.
		let lease: TerminalVmLease | undefined
		if (isVmSandbox(kind)) {
			const vm = vmNameFor({ scope: kind === 'vm-task' ? 'task' : 'shared', taskId: entry.taskId })
			entry.starting = `Starting VM ${vm}…`
			for (const id of entry.channels) this.deps.send({ t: 'starting', id, detail: entry.starting })
			try {
				lease = await acquireTerminalVm(this.vms, {
					kind,
					taskId: entry.taskId,
					sessionId: session.id,
					resources: task.vmResources,
					cwd,
					agent: environment.agent,
					githubEnv: environment.githubEnv,
				})
			} catch (error) {
				// VmBusyError says why (another session holds the VM with other mounts) and when to retry.
				logger.warn({ error, taskId: entry.taskId, vm }, 'Could not start the VM for a task terminal')
				if (current()) this.end(entry, errorMessage(error), null)
				return
			}
			// Closed, ended or restarted while the VM started: this start's lease is nobody's.
			if (!current()) {
				lease.release()
				return
			}
			entry.lease = lease
		}

		// A Docker task's (Claude) shell runs in the agent's container, or a fresh one from its spec.
		let container: TerminalContainer | undefined
		if (kind === 'docker' && environment.agent === 'claude') {
			try {
				container = await chooseTerminalContainer(this.docker, {
					taskId: entry.taskId,
					sessionId: session.id,
					cwd,
					githubEnv: environment.githubEnv,
				})
			} catch (error) {
				logger.warn({ error, taskId: entry.taskId }, 'Could not choose a container for a task terminal')
				if (current()) this.end(entry, errorMessage(error), null)
				return
			}
			// Closed, ended or restarted while docker answered; a fresh container isn't started yet.
			if (!current()) return
		}

		let command: ResolvedTerminalCommand
		try {
			command = resolveTerminalCommand({
				kind,
				cwd,
				env: environment.env,
				lease,
				container,
				agent: environment.agent,
			})
		} catch (error) {
			logger.warn({ error, taskId: entry.taskId }, 'Could not prepare a task terminal command')
			this.end(entry, `could not start the shell: ${errorMessage(error)}`, null)
			return
		}
		if (!command.ok) {
			this.end(entry, command.reason, null)
			return
		}
		entry.cleanup = command.cleanup ?? null

		let pty: Pty
		try {
			pty = this.deps.spawner.spawn(command.argv, {
				cwd: command.cwd,
				env: command.env,
				cols: entry.cols,
				rows: entry.rows,
				onData: (bytes) => {
					if (entry.pty !== pty) return
					entry.output.push(bytes)
					for (const id of entry.channels) this.deps.send(encodeChannelFrame(id, bytes))
				},
				onExit: (code) => {
					if (entry.pty !== pty) return
					entry.pty = null
					const reason = code === null ? 'shell killed' : 'shell exited'
					if (container?.kind !== 'agent') {
						this.end(entry, reason, code)
						return
					}
					// `docker exec` also ends when the agent's container does: say so, so the user
					// knows a reconnect lands in a fresh container (or the next run's).
					void container.running().then(
						(running) => {
							if (current()) this.end(entry, running ? reason : TERMINAL_END.agentRunEnded, code)
						},
						() => {
							if (current()) this.end(entry, reason, code)
						},
					)
				},
			})
		} catch (error) {
			logger.warn({ error, taskId: entry.taskId, cwd: command.cwd }, 'Could not start a task terminal')
			this.end(entry, `could not start the shell: ${errorMessage(error)}`, null)
			return
		}
		entry.pty = pty
		entry.starting = null
		entry.output.clear()
		entry.opened = { kind, cwd: command.cwd, target: command.target }
		this.broadcast(entry, { t: 'opened', ...entry.opened })
		logger.info({ taskId: entry.taskId, sessionId: entry.sessionId, kind }, 'Task terminal opened')
	}
}
