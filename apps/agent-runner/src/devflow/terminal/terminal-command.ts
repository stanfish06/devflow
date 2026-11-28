import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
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
import {
	containerRunning,
	type DockerRunner,
	dockerCli,
	dockerCliEnvironment,
	dockerRunArgs,
	dockerUser,
	existingMounts,
	findAgentContainer,
	sandboxClaudeConfigDir,
	sandboxMountPaths,
	TERMINAL_CONTAINER_LABEL,
} from '../docker-sandbox'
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
	/** A Docker kind's container (see {@link chooseTerminalContainer}); the shell runs in it. */
	readonly container?: TerminalContainer
	/** The session's agent: a Codex session of a Docker task runs on the host, and so does its shell. */
	readonly agent?: AgentKind
}

/**
 * Where a Docker task's shell runs: the agent's running container, joined with `docker exec`, or,
 * with no agent run live, a fresh container started from the agent's own spec.
 */
export type TerminalContainer =
	| {
			readonly kind: 'agent'
			readonly container: string
			/** Whether the container still runs: when it doesn't, the agent's run ended under the shell. */
			readonly running: () => Promise<boolean>
	  }
	| {
			readonly kind: 'fresh'
			readonly name: string
			/** The host paths the agent's container mounts, at the same paths. */
			readonly mounts: readonly string[]
			/** Remove the container; with a TTY, ending the docker CLI leaves it running. */
			readonly remove: () => void
	  }

/** What every terminal advertises, on top of the agent's environment. */
export const TERMINAL_ENV = { TERM: 'xterm-256color', COLORTERM: 'truecolor' } as const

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

/** Why a Docker task's shell ended when the agent's container it joined has gone. */
export const AGENT_RUN_ENDED = 'agent run ended'

/**
 * The command a task's terminal runs, chosen by where its agent runs: a login shell on the host;
 * `bash -l` in the task's VM under the lease the caller holds; or, for Docker, `bash -l` in the
 * container the caller chose (the agent's, or a fresh one built from the agent's spec).
 */
export function resolveTerminalCommand(input: TerminalCommandInput): ResolvedTerminalCommand {
	switch (input.kind) {
		case 'none':
			return hostShell(input)
		case 'vm-shared':
		case 'vm-task': {
			if (!input.lease) return { ok: false, reason: 'the VM is not held for this terminal' }
			// limactl runs on the host, from the worktree (the same path as in the guest).
			const vm = input.lease.terminalCommand({ cwd: input.cwd, env: input.env })
			return { ok: true, argv: vm.argv, cwd: input.cwd, env: vm.env, target: 'vm', cleanup: vm.cleanup }
		}
		case 'docker': {
			// The Docker sandbox is Claude Code's: a Codex session of a Docker task runs on the host.
			if (input.agent === 'codex') return hostShell(input)
			if (!input.container) return { ok: false, reason: 'no container was chosen for this terminal' }
			return input.container.kind === 'agent'
				? agentContainerShell(input, input.container.container)
				: freshContainerShell(input, input.container)
		}
	}
}

function hostShell(input: TerminalCommandInput): ResolvedTerminalCommand {
	return { ok: true, argv: [loginShell(input.env), '-l'], cwd: input.cwd, env: input.env, target: 'host' }
}

/**
 * `docker exec` into the agent's container: the shell inherits the container's env (the agent's
 * `--env` keys), so only the terminal variables are passed, by name.
 */
function agentContainerShell(input: TerminalCommandInput, container: string): ResolvedTerminalCommand {
	const terminalEnv = {
		TERM: input.env.TERM ?? TERMINAL_ENV.TERM,
		COLORTERM: input.env.COLORTERM ?? TERMINAL_ENV.COLORTERM,
	}
	return {
		ok: true,
		argv: [
			'docker',
			'exec',
			'-it',
			...Object.keys(terminalEnv).flatMap((key) => ['-e', key]),
			'--user',
			dockerUser(),
			'--workdir',
			input.cwd,
			container,
			'bash',
			'-l',
		],
		cwd: input.cwd,
		env: dockerCliEnvironment(terminalEnv),
		target: 'agent container',
	}
}

/**
 * `docker run` of the agent's spec ({@link dockerRunArgs}) with a TTY, the terminal's own name and
 * label, and `bash -l`. The env reaches the container by name, its values through the CLI's env.
 */
function freshContainerShell(
	input: TerminalCommandInput,
	container: Extract<TerminalContainer, { kind: 'fresh' }>,
): ResolvedTerminalCommand {
	return {
		ok: true,
		argv: [
			'docker',
			...dockerRunArgs({
				name: container.name,
				labels: [TERMINAL_CONTAINER_LABEL],
				tty: true,
				cwd: input.cwd,
				mounts: container.mounts,
				envKeys: Object.keys(input.env),
				command: ['bash', '-l'],
			}),
		],
		cwd: input.cwd,
		env: dockerCliEnvironment(input.env),
		target: 'fresh container (agent idle)',
		cleanup: container.remove,
	}
}

/** A terminal container's name: `devflow-term-<last 12 hex of the task>-<suffix>`. */
export function terminalContainerName(taskId: string, suffix = randomUUID().slice(0, 8)): string {
	return `devflow-term-${taskId.replace(/-/g, '').slice(-12)}-${suffix}`
}

/** Where a Docker task's terminal finds the agent's container, or the agent's spec for a fresh one. */
export interface TerminalDockerSources {
	/** The docker CLI. */
	readonly run: DockerRunner
	/**
	 * The host paths the session's agent container mounts (at the same paths), worked out as its
	 * launch does: the worktree, the sandbox's Claude config, the agent's directories, the session's
	 * GitHub credentials and the repository's git directory. Only paths that exist, outermost first.
	 */
	agentMounts(input: {
		readonly sessionId: string
		readonly cwd: string
		readonly githubEnv: GithubEnv | null
	}): Promise<readonly string[]>
}

/**
 * Choose a Docker task's container: the selected session's running agent container, else the
 * task's most recently started one, else a fresh container with the agent's mounts. Fails when
 * docker can't be asked.
 */
export async function chooseTerminalContainer(
	sources: TerminalDockerSources,
	input: {
		readonly taskId: string
		readonly sessionId: string
		readonly cwd: string
		readonly githubEnv: GithubEnv | null
	},
): Promise<TerminalContainer> {
	const container = await findAgentContainer({ taskId: input.taskId, sessionId: input.sessionId }, sources.run)
	if (container) return { kind: 'agent', container, running: () => containerRunning(container, sources.run) }
	const name = terminalContainerName(input.taskId)
	const mounts = await sources.agentMounts(input)
	return {
		kind: 'fresh',
		name,
		mounts,
		remove: () => {
			void sources.run(['rm', '-f', name]).then((result) => {
				if (result.status !== 0 && !/no such container/i.test(result.stderr)) {
					logger.warn(
						{ container: name, stderr: result.stderr.trim() },
						'Could not remove a task terminal container',
					)
				}
			})
		},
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
 * The paths a session's Claude Code run mounts besides its worktree and GitHub credentials, worked
 * out as its launch does: the configured repositories' directories, the workflow plugin and the
 * artifacts root.
 */
async function claudeAgentPaths(
	input: { readonly sessionId: string; readonly cwd: string },
	homeDirectory: string,
): Promise<{ readonly paths: readonly (string | undefined)[]; readonly workflowPluginPath: string }> {
	const workflowPluginPath = await ensureRpiPluginOnDisk()
	const configuredDirectories = await loadConfiguredRepoContext(input).then(
		(configured) => configured.additionalDirectories,
		(error: unknown) => {
			logger.warn(
				{ error, sessionId: input.sessionId },
				'Task terminal mounts go without configured repositories',
			)
			return []
		},
	)
	return {
		paths: [...configuredDirectories, workflowPluginPath, join(homeDirectory, '.devflow', 'artifacts')],
		workflowPluginPath,
	}
}

/**
 * The daemon's VMs: its VM manager, and the agent's paths worked out as its launch does: for Claude,
 * {@link claudeAgentPaths}; for Codex, the task's artifact storage.
 */
export function daemonTerminalVmSources(homeDirectory = homedir()): TerminalVmSources {
	return {
		acquire: (input) => vmManager.acquire(input),
		agentPaths: async ({ sessionId, taskId, agent, cwd }) => {
			if (agent === 'codex') {
				return { paths: [getArtifactStoragePath(taskId)], workflowPluginPath: await ensureRpiPluginOnDisk() }
			}
			return claudeAgentPaths({ sessionId, cwd }, homeDirectory)
		},
	}
}

/** The daemon's docker CLI, and the mounts a session's Claude Code container gets. */
export function daemonTerminalDockerSources(homeDirectory = homedir()): TerminalDockerSources {
	return {
		run: dockerCli,
		agentMounts: async ({ sessionId, cwd, githubEnv }) => {
			const { paths } = await claudeAgentPaths({ sessionId, cwd }, homeDirectory)
			// The agent's launch creates its HOME inside the sandbox's Claude config; so does the terminal's.
			mkdirSync(join(sandboxClaudeConfigDir(), 'home'), { recursive: true })
			return existingMounts(sandboxMountPaths({ cwd, mountPaths: paths, githubEnv }))
		},
	}
}
