/**
 * The environment a session's agent process gets, in one place. The agent launches build their env
 * from these pieces, and the task terminal calls {@link agentEnvironment} so its shell gets the same:
 *
 * - Claude Code: {@link claudeBaseEnv} (the SDK's `env` option). On the host that is the process env
 *   as is; in a Docker container the sandbox allowlist ({@link sandboxEnvironment}) applies to it; in
 *   a VM the same allowlist, minus HOME ({@link vmGuestEnvironment}).
 * - Codex (`coding_agent` 'codelayer'): {@link codexEnvironment} on the host, which is also where a
 *   Docker task runs it, or {@link vmCodexEnvironment} in a VM.
 *
 * Everything here is pure: no files are written and nothing is spawned.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'

import { withGithubEnvironment, type GithubEnv } from '@/effects/services/github-credentials/credential-files'

import { DEVFLOW_SECRET_ENV, sandboxClaudeConfigDir, sandboxEnvironment } from './docker-sandbox'

type Env = Readonly<Record<string, string | undefined>>

/** The coding agents devflow launches. */
export type AgentKind = 'claude' | 'codex'

/** The Claude Code settings every devflow run starts with; the inherited env can override them. */
const CLAUDE_ENV_DEFAULTS = {
	CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
	CLAUDE_CODE_DISABLE_CRON: '1',
	CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
	CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
	ENABLE_TOOL_SEARCH: 'auto:5',
	CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '0',
	CLAUDE_AGENT_SDK_MCP_NO_PREFIX: '0',
	CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1',
	CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS: '20000',
	MCP_CONNECTION_NONBLOCKING: '0',
	CLAUDE_CODE_ENABLE_BACKGROUND_PLUGIN_REFRESH: '1',
} as const

/**
 * The env the Claude Agent SDK runs Claude Code with: devflow's defaults, the inherited env, the
 * session's commit attribution, then the GitHub account's pointers (which drop every variable that
 * would override them). The SDK replaces the process env with exactly this; a sandbox spawner then
 * narrows it to what may enter the container or VM.
 */
export function claudeBaseEnv(input: {
	readonly inheritedEnv: Env
	readonly commitAttributionEnv?: Readonly<Record<string, string>>
	/** Null keeps the host's own gh login: the env is then exactly what it was before accounts existed. */
	readonly githubEnv: GithubEnv | null
	/** The session's effort; `high` when it has none. */
	readonly effortLevel?: string | null
}): Record<string, string | undefined> {
	return withGithubEnvironment(
		{
			CLAUDE_CODE_EFFORT_LEVEL: input.effortLevel ?? 'high',
			...CLAUDE_ENV_DEFAULTS,
			...input.inheritedEnv,
			...input.commitAttributionEnv,
		},
		input.githubEnv,
	)
}

/** A VM guest keeps its own HOME (tool caches, nix profile); only Claude's config comes from the host. */
export function vmGuestEnvironment(env: Readonly<Record<string, string>>): Record<string, string> {
	const { HOME: _home, ...guest } = env
	return guest
}

/** Where Codex keeps its login and sessions on the host; mounted at the same path into a VM. */
export const codexHome = (env: Env = process.env) => env.CODEX_HOME ?? join(homedir(), '.codex')

/** What a Codex process in a VM gets of the daemon's env: Codex and OpenAI settings, git identity, devflow metadata. */
const VM_CODEX_ENV_ALLOW = /^(CODEX_|OPENAI_|DEVFLOW_|GIT_(AUTHOR|COMMITTER)_|GH_TOKEN$|RUST_LOG$)/

export function vmCodexEnvironment(githubEnv: GithubEnv | null, env: Env = process.env): Record<string, string> {
	const allowed: Record<string, string> = {}
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && VM_CODEX_ENV_ALLOW.test(key) && !DEVFLOW_SECRET_ENV.test(key)) allowed[key] = value
	}
	const result: Record<string, string> = {}
	for (const [key, value] of Object.entries(withGithubEnvironment(allowed, githubEnv))) {
		if (value !== undefined) result[key] = value
	}
	// The guest's HOME differs from the host's; point Codex at the mounted host login.
	result.CODEX_HOME = codexHome(env)
	return result
}

/**
 * The Codex process env for a session: the daemon's own, pointed at the session's GitHub account
 * when it has one. Codex runs on the host, so the account's gitconfig keeps the user's own global
 * git config underneath. Null keeps the host's own gh login and the env exactly as before.
 */
export function codexEnvironment(githubEnv: GithubEnv | null, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return withGithubEnvironment(env, githubEnv)
}

/** Everything the agent launch computes that decides its env. */
export interface AgentEnvInput {
	readonly agent: AgentKind
	/** Where the agent runs. Codex runs on the host for a Docker task (the Docker sandbox is Claude's). */
	readonly kind: TaskSandbox
	/** The daemon's process env. */
	readonly inheritedEnv: Env
	/** The session's GitHub account pointers; null keeps the host's own gh login. */
	readonly githubEnv: GithubEnv | null
	/** Claude runs only: the session's commit attribution. Codex runs carry none. */
	readonly commitAttributionEnv?: Readonly<Record<string, string>>
	readonly claudeOptions?: {
		readonly effortLevel?: string | null
		/** The sandbox's Claude config directory; defaults to DEVFLOW_HOME/sandbox/claude. */
		readonly configDir?: string
	}
}

const definedValues = (env: Env): Record<string, string> => {
	const result: Record<string, string> = {}
	for (const [key, value] of Object.entries(env)) if (value !== undefined) result[key] = value
	return result
}

/**
 * The env the selected session's agent process runs with, by agent and sandbox kind. Built from the
 * same pieces as the agent launch, so a shell started with it sees what the agent sees: the same
 * tool paths, git identity and `gh` login.
 */
export function agentEnvironment(input: AgentEnvInput): Record<string, string> {
	const vm = input.kind === 'vm-shared' || input.kind === 'vm-task'
	if (input.agent === 'codex') {
		return vm
			? vmCodexEnvironment(input.githubEnv, input.inheritedEnv)
			: definedValues(codexEnvironment(input.githubEnv, input.inheritedEnv))
	}
	const base = claudeBaseEnv({
		inheritedEnv: input.inheritedEnv,
		commitAttributionEnv: input.commitAttributionEnv,
		githubEnv: input.githubEnv,
		effortLevel: input.claudeOptions?.effortLevel,
	})
	if (input.kind === 'none') return definedValues(base)
	const sandboxed = sandboxEnvironment(base, {
		configDir: input.claudeOptions?.configDir ?? sandboxClaudeConfigDir(),
		githubEnv: input.githubEnv,
	})
	return vm ? vmGuestEnvironment(sandboxed) : sandboxed
}
