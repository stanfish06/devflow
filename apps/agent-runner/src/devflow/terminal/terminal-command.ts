import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'
import type { TerminalTarget } from '@devflow/schemas/zod/terminal/protocol'

import type { GithubEnv } from '@/effects/services/github-credentials/credential-files'
import { getArtifactStoragePath } from '@/lib/artifact-paths'
import { loadConfiguredRepoContext } from '@/lib/configured-repos/service'
import logger from '@/logger'
import { ensureRpiPluginOnDisk } from '@/plugins/ensure-plugin'

import type { AgentKind } from '../agent-env'
import { vmLeaseInputFor } from '../agent-sandbox'
import { type VmLease, type VmLeaseInput, type VmResources, vmManager } from '../vm-sandbox'

/** What a terminal runs: the process, where it starts, its environment, and where that is. */
export interface TerminalCommand {
	readonly argv: readonly string[]
	readonly cwd: string
	readonly env: Record<string, string>
	readonly target: TerminalTarget
	/** Removes what starting the command staged on the host (a VM's env file); call once it has ended. */
	readonly cleanup?: () => void
}

/** The part of a VM lease a terminal uses. */
export type TerminalVmLease = Pick<VmLease, 'name' | 'terminalCommand' | 'release'>

export type ResolvedTerminalCommand =
	| ({ readonly ok: true } & TerminalCommand)
	| { readonly ok: false; readonly reason: string }

export interface TerminalCommandInput {
	readonly kind: TaskSandbox
	/** The shell's working directory: the session's worktree, expanded. */
	readonly cwd: string
	/** The shell's environment: the agent's, plus {@link TERMINAL_ENV} (see terminal-env.ts). */
	readonly env: Record<string, string>
	/** A VM kind's lease (see {@link acquireTerminalVm}); the shell runs in that VM. */
	readonly lease?: TerminalVmLease
}

/** What every terminal advertises, on top of the agent's environment. */
export const TERMINAL_ENV = { TERM: 'xterm-256color', COLORTERM: 'truecolor' } as const

export const UNSUPPORTED_SANDBOX = 'unsupported sandbox'

/** The session's working directory as an absolute path; HOME is resolved only by this host. */
export function expandWorkingDirectory(workingDirectory: string, homeDirectory = homedir()): string {
	if (workingDirectory === '~') return homeDirectory
	const expanded = workingDirectory.startsWith('~/')
		? join(homeDirectory, workingDirectory.slice(2))
		: workingDirectory
	return isAbsolute(expanded) ? expanded : resolve(homeDirectory, expanded)
}

/** The user's login shell, falling back to bash. */
export function loginShell(env: Readonly<Record<string, string | undefined>>): string {
	const shell = env.SHELL
	return shell && isAbsolute(shell) ? shell : '/bin/bash'
}

/** Whether a task's terminal can run where its agent does yet: the host and VMs so far, not Docker. */
export function terminalSupports(kind: TaskSandbox): boolean {
	return kind !== 'docker'
}

/**
 * The command a task's terminal runs, chosen by where its agent runs: a login shell on the host, or
 * `bash -l` in the task's VM under the lease the caller holds. Docker answers `unsupported sandbox`
 * until it gets its own command.
 */
export function resolveTerminalCommand(input: TerminalCommandInput): ResolvedTerminalCommand {
	switch (input.kind) {
		case 'none':
			return { ok: true, argv: [loginShell(input.env), '-l'], cwd: input.cwd, env: input.env, target: 'host' }
		case 'vm-shared':
		case 'vm-task': {
			if (!input.lease) return { ok: false, reason: 'the VM is not held for this terminal' }
			// limactl runs on the host, from the worktree (the same path as in the guest).
			const vm = input.lease.terminalCommand({ cwd: input.cwd, env: input.env })
			return { ok: true, argv: vm.argv, cwd: input.cwd, env: vm.env, target: 'vm', cleanup: vm.cleanup }
		}
		case 'docker':
			return { ok: false, reason: UNSUPPORTED_SANDBOX }
	}
}

/** Where a VM task's terminal gets its VM: a lease, asked for with the session agent's mounts. */
export interface TerminalVmSources {
	acquire(input: VmLeaseInput): Promise<TerminalVmLease>
	/**
	 * The paths besides the worktree and GitHub credentials that the session's agent mounts in its
	 * VM (vmLeaseInputFor's `paths`), and the workflow plugin it loads there.
	 */
	agentPaths(input: {
		readonly sessionId: string
		readonly taskId: string
		readonly agent: AgentKind
		readonly cwd: string
	}): Promise<{ readonly paths: readonly (string | undefined)[]; readonly workflowPluginPath?: string }>
}

export interface TerminalVmInput {
	readonly kind: 'vm-shared' | 'vm-task'
	readonly taskId: string
	readonly sessionId: string
	readonly resources?: Partial<VmResources>
	readonly cwd: string
	readonly agent: AgentKind
	readonly githubEnv: GithubEnv | null
}

/** The lease input a VM task's terminal asks for: its session agent's, so the two share one mount set. */
export async function terminalVmLeaseInput(sources: TerminalVmSources, input: TerminalVmInput): Promise<VmLeaseInput> {
	const agent = await sources.agentPaths(input)
	return vmLeaseInputFor({
		agent: input.agent,
		sandbox: input.kind,
		taskId: input.taskId,
		resources: input.resources,
		cwd: input.cwd,
		githubEnv: input.githubEnv,
		paths: agent.paths,
		workflowPluginPath: agent.workflowPluginPath,
	})
}

/**
 * Wake (creating it if needed) and hold the task's VM for a terminal, with the mounts its session's
 * agent asks for. Fails with VmBusyError when the VM would have to restart under another session.
 */
export async function acquireTerminalVm(sources: TerminalVmSources, input: TerminalVmInput): Promise<TerminalVmLease> {
	return sources.acquire(await terminalVmLeaseInput(sources, input))
}

/**
 * The daemon's VMs: its VM manager, and the agent's paths worked out as its launch does: for Claude,
 * the configured repositories' directories, the workflow plugin and the artifacts root; for Codex,
 * the task's artifact storage.
 */
export function daemonTerminalVmSources(homeDirectory = homedir()): TerminalVmSources {
	return {
		acquire: (input) => vmManager.acquire(input),
		agentPaths: async ({ sessionId, taskId, agent, cwd }) => {
			const workflowPluginPath = await ensureRpiPluginOnDisk()
			if (agent === 'codex') return { paths: [getArtifactStoragePath(taskId)], workflowPluginPath }
			const configuredDirectories = await loadConfiguredRepoContext({ cwd, sessionId }).then(
				(configured) => configured.additionalDirectories,
				(error: unknown) => {
					logger.warn({ error, sessionId }, 'Task terminal VM mounts go without configured repositories')
					return []
				},
			)
			return {
				paths: [...configuredDirectories, workflowPluginPath, join(homeDirectory, '.devflow', 'artifacts')],
				workflowPluginPath,
			}
		},
	}
}
