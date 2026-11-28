import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'
import { encodeChannelFrame, type HostControl, type HostOpen } from '@devflow/schemas/zod/terminal/protocol'

import logger from '@/logger'

import { sessionSandbox, waitForTaskSandbox } from '../agent-sandbox'
import type { Pty, PtySpawner } from './pty'
import { resolveTerminalCommand } from './terminal-command'

/** The rows the service reads from the daemon's host-scoped collections. */
export interface TerminalSources {
	readonly sessions: {
		get(id: string):
			| {
					readonly id: string
					readonly task_id: string | null
					readonly host_id: string
					readonly working_directory: string
			  }
			| undefined
	}
	readonly tasks: {
		get(id: string):
			| {
					readonly sandbox?: TaskSandbox | null
					readonly vm_cpus?: number | null
					readonly vm_memory_gib?: number | null
			  }
			| undefined
	}
}

/** A control frame for the relay, or an encoded `[channel id][bytes]` frame. */
export type TerminalOutbound = HostControl | Uint8Array

export interface TerminalServiceDeps {
	readonly collections: TerminalSources
	readonly hostId: string
	readonly spawner: PtySpawner
	readonly send: (frame: TerminalOutbound) => void
	/** The daemon's environment; defaults to `process.env`. */
	readonly inheritedEnv?: Readonly<Record<string, string | undefined>>
	/** The host's DEVFLOW_AGENT_SANDBOX, for a task without its own sandbox. */
	readonly hostDefaultSandbox?: string
	readonly homeDirectory?: string
	/** How long to wait for a task row that hasn't synced yet. */
	readonly taskSyncTimeoutMs?: number
}

interface TerminalEntry {
	readonly pty: Pty
}

/**
 * The daemon's terminals: one PTY per channel id the relay minted. Before it spawns anything it
 * repeats a cheaper version of the relay's check: the session must be in this host's own sessions
 * collection and belong to the requested task.
 */
export class TerminalService {
	private readonly entries = new Map<string, TerminalEntry>()
	/** Channels whose open is still waiting (for the task row); closing one cancels its open. */
	private readonly opening = new Set<string>()

	constructor(private readonly deps: TerminalServiceDeps) {}

	async open(message: HostOpen): Promise<void> {
		const { id } = message
		if (this.entries.has(id) || this.opening.has(id)) return
		const refuse = (reason: string) => this.deps.send({ t: 'exited', id, code: null, reason })

		const session = this.deps.collections.sessions.get(message.sessionId)
		if (!session || session.host_id !== this.deps.hostId || session.task_id !== message.taskId) {
			refuse('session not found on this host')
			return
		}

		this.opening.add(id)
		let kind: TaskSandbox
		try {
			const task = await waitForTaskSandbox(
				(taskId) => this.deps.collections.tasks.get(taskId),
				message.taskId,
				this.deps.taskSyncTimeoutMs,
			)
			kind = sessionSandbox(task, this.deps.hostDefaultSandbox ?? process.env.DEVFLOW_AGENT_SANDBOX)
		} catch (error) {
			if (this.opening.delete(id)) refuse(error instanceof Error ? error.message : String(error))
			return
		}
		// Closed while waiting.
		if (!this.opening.delete(id)) return

		const command = resolveTerminalCommand({
			kind,
			workingDirectory: session.working_directory,
			inheritedEnv: this.deps.inheritedEnv ?? process.env,
			homeDirectory: this.deps.homeDirectory,
		})
		if (!command.ok) {
			refuse(command.reason)
			return
		}

		let pty: Pty
		try {
			pty = this.deps.spawner.spawn(command.argv, {
				cwd: command.cwd,
				env: command.env,
				cols: message.cols,
				rows: message.rows,
				onData: (bytes) => {
					if (this.entries.get(id)?.pty === pty) this.deps.send(encodeChannelFrame(id, bytes))
				},
				onExit: (code) => {
					if (this.entries.get(id)?.pty !== pty) return
					this.entries.delete(id)
					this.deps.send({ t: 'exited', id, code, reason: code === null ? 'shell killed' : 'shell exited' })
				},
			})
		} catch (error) {
			logger.warn({ error, taskId: message.taskId, cwd: command.cwd }, 'Could not start a task terminal')
			refuse(`could not start the shell: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		this.entries.set(id, { pty })
		this.deps.send({ t: 'opened', id, kind, cwd: command.cwd, target: command.target })
		logger.info({ taskId: message.taskId, sessionId: message.sessionId, kind }, 'Task terminal opened')
	}

	write(id: string, bytes: Uint8Array): void {
		this.entries.get(id)?.pty.write(bytes)
	}

	resize(id: string, cols: number, rows: number): void {
		this.entries.get(id)?.pty.resize(cols, rows)
	}

	/** End a channel's PTY. The relay already forgot the channel, so no `exited` is sent. */
	close(id: string): void {
		this.opening.delete(id)
		const entry = this.entries.get(id)
		if (!entry) return
		this.entries.delete(id)
		entry.pty.kill()
	}

	/** Kill every PTY, telling each client why. Called when the daemon stops. */
	shutdown(): void {
		this.opening.clear()
		for (const [id, entry] of [...this.entries]) {
			this.entries.delete(id)
			this.deps.send({ t: 'exited', id, code: null, reason: 'daemon stopped' })
			entry.pty.kill()
		}
	}

	/** Run one control frame from the relay. */
	handle(control: HostControl): void {
		switch (control.t) {
			case 'open':
				void this.open(control).catch((error: unknown) => {
					logger.error({ error }, 'Task terminal open failed')
					this.deps.send({ t: 'exited', id: control.id, code: null, reason: 'could not open the terminal' })
				})
				return
			case 'resize':
				this.resize(control.id, control.cols, control.rows)
				return
			// Until PTYs outlive their sockets, a detached channel is a closed one.
			case 'close':
			case 'detach':
				this.close(control.id)
				return
			case 'opened':
			case 'exited':
				return
		}
	}

	/** How many PTYs are running. */
	get size(): number {
		return this.entries.size
	}
}
