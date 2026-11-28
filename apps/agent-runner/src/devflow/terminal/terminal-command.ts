import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'
import type { TerminalTarget } from '@devflow/schemas/zod/terminal/protocol'

import { DEVFLOW_SECRET_ENV } from '../docker-sandbox'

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
	/** The session's working directory, as stored: it may start with `~`. */
	readonly workingDirectory: string
	/** The daemon's own environment. */
	readonly inheritedEnv: Readonly<Record<string, string | undefined>>
	readonly homeDirectory?: string
}

/** What every terminal advertises, on top of the environment it inherits. */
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

/**
 * The host's environment for a shell started in `cwd`: every string value except devflow's own
 * secrets, plus {@link TERMINAL_ENV}. PWD is the shell's own directory, not the daemon's. Phase 4
 * replaces this with the selected session's agent environment.
 */
export function hostShellEnvironment(
	inherited: Readonly<Record<string, string | undefined>>,
	cwd: string,
): Record<string, string> {
	const env: Record<string, string> = {}
	for (const [key, value] of Object.entries(inherited)) {
		if (value !== undefined && key !== 'OLDPWD' && !DEVFLOW_SECRET_ENV.test(key)) env[key] = value
	}
	return { ...env, PWD: cwd, ...TERMINAL_ENV }
}

/** The user's login shell, falling back to bash. */
export function loginShell(env: Readonly<Record<string, string | undefined>>): string {
	const shell = env.SHELL
	return shell && isAbsolute(shell) ? shell : '/bin/bash'
}

/**
 * The command a task's terminal runs, chosen by where its agent runs. Only `none` (the host) is
 * supported so far; VMs and Docker answer `unsupported sandbox` until they get their own commands.
 */
export function resolveTerminalCommand(input: TerminalCommandInput): ResolvedTerminalCommand {
	switch (input.kind) {
		case 'none': {
			const cwd = expandWorkingDirectory(input.workingDirectory, input.homeDirectory)
			const env = hostShellEnvironment(input.inheritedEnv, cwd)
			return { ok: true, argv: [loginShell(env), '-l'], cwd, env, target: 'host' }
		}
		case 'docker':
		case 'vm-shared':
		case 'vm-task':
			return { ok: false, reason: UNSUPPORTED_SANDBOX }
	}
}
