import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'
import type { TerminalTarget } from '@devflow/schemas/zod/terminal/protocol'

/** What a terminal runs: the process, where it starts, its environment, and where that is. */
export interface TerminalCommand {
	readonly argv: readonly string[]
	readonly cwd: string
	readonly env: Record<string, string>
	readonly target: TerminalTarget
}

export type ResolvedTerminalCommand =
	| ({ readonly ok: true } & TerminalCommand)
	| { readonly ok: false; readonly reason: string }

export interface TerminalCommandInput {
	readonly kind: TaskSandbox
	/** The shell's working directory: the session's worktree, expanded. */
	readonly cwd: string
	/** The shell's environment: the agent's, plus {@link TERMINAL_ENV} (see terminal-env.ts). */
	readonly env: Record<string, string>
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

/** Whether a task's terminal can run where its agent does yet; only `none` (the host) so far. */
export function terminalSupports(kind: TaskSandbox): boolean {
	return kind === 'none'
}

/**
 * The command a task's terminal runs, chosen by where its agent runs. Only `none` (the host) is
 * supported so far; VMs and Docker answer `unsupported sandbox` until they get their own commands.
 */
export function resolveTerminalCommand(input: TerminalCommandInput): ResolvedTerminalCommand {
	switch (input.kind) {
		case 'none':
			return { ok: true, argv: [loginShell(input.env), '-l'], cwd: input.cwd, env: input.env, target: 'host' }
		case 'docker':
		case 'vm-shared':
		case 'vm-task':
			return { ok: false, reason: UNSUPPORTED_SANDBOX }
	}
}
