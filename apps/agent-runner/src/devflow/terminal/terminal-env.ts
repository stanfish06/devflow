/**
 * The environment a task terminal's shell starts with: the selected session's agent env, built by
 * {@link agentEnvironment} from the same inputs the agent launch resolves, plus TERM and COLORTERM.
 *
 * The session's GitHub credential directory is prepared like an agent run's and held for as long as
 * the shell lives: the returned `release` drops that hold, and the last hold removes the files.
 */
import type { TaskSandbox } from '@devflow/schemas/zod/host/agent-sandbox'
import { Effect } from 'effect'

import type { GithubEnv } from '@/effects/services/github-credentials/credential-files'
import {
	GithubCredentials,
	type PrepareGithubCredentialsInput,
} from '@/effects/services/github-credentials/github-credentials.service'
import { commitAttributionEnv } from '@/lib/git/commit-attribution'
import logger from '@/logger'

import { type AgentKind, agentEnvironment } from '../agent-env'
import { githubCredentialScope } from '../agent-sandbox'
import { DEVFLOW_SECRET_ENV } from '../docker-sandbox'
import { TERMINAL_ENV } from './terminal-command'

type Env = Readonly<Record<string, string | undefined>>

/** The session's GitHub account, as an acquire / release pair (the GithubCredentials service). */
export interface TerminalGithubCredentials {
	/** Null keeps the host's own gh login. Every successful prepare must be paired with one release. */
	prepare(input: PrepareGithubCredentialsInput): Promise<GithubEnv | null>
	release(sessionId: string): Promise<void>
}

/** What the terminal needs, besides the session, to build its agent's env. */
export interface TerminalEnvSources {
	readonly githubCredentials: TerminalGithubCredentials
	/** The commit attribution env a Claude run of the session carries. */
	readonly commitAttributionEnv: (input: {
		readonly sessionId: string
		readonly cwd: string
	}) => Promise<Record<string, string>>
}

/** The session row fields that decide its agent's env. */
export interface TerminalEnvSession {
	readonly id: string
	readonly task_id: string | null
	readonly coding_agent?: string | null
	readonly effort?: string | null
}

export interface TerminalEnvInput {
	readonly session: TerminalEnvSession
	readonly kind: TaskSandbox
	/** The shell's working directory (the session's worktree, expanded). */
	readonly cwd: string
	/** The daemon's process env. */
	readonly inheritedEnv: Env
}

export interface PreparedTerminalEnvironment {
	readonly env: Record<string, string>
	/** The session's agent, whose sandbox mounts the shell's sandbox mirrors. */
	readonly agent: AgentKind
	/** The session's GitHub credential directory pointers, null for the host's own login. */
	readonly githubEnv: GithubEnv | null
	/** Drop the shell's hold on the session's GitHub credentials. Safe to call more than once. */
	release(): Promise<void>
}

/** Codex sessions run under the CodeLayer slot; every other session's agent is Claude Code. */
export function terminalAgent(session: Pick<TerminalEnvSession, 'coding_agent'>): AgentKind {
	return session.coding_agent === 'codelayer' ? 'codex' : 'claude'
}

/**
 * Where the agent's GitHub credential files may include the host user's own git config: Claude in
 * any sandbox can't see it; Codex runs on the host for everything but a VM.
 */
export function terminalGithubScope(agent: AgentKind, kind: TaskSandbox): 'host' | 'sandbox' {
	if (agent === 'codex') return kind === 'vm-shared' || kind === 'vm-task' ? 'sandbox' : 'host'
	return githubCredentialScope(kind)
}

/**
 * The shell's env from its agent's: devflow's own secrets (the daemon's signing key, URLs that can
 * carry credentials) never reach an interactive shell, the same rule the sandboxes apply; PWD is the
 * shell's own directory, not the daemon's; and TERM and COLORTERM describe the terminal.
 */
export function terminalEnvironment(agentEnv: Readonly<Record<string, string>>, cwd: string): Record<string, string> {
	const env: Record<string, string> = {}
	for (const [key, value] of Object.entries(agentEnv)) {
		if (key !== 'OLDPWD' && !DEVFLOW_SECRET_ENV.test(key)) env[key] = value
	}
	return { ...env, PWD: cwd, ...TERMINAL_ENV }
}

/**
 * Prepare the session's GitHub credentials and commit attribution as its agent's launch does, and
 * build the shell's env from them. Fails, as the agent would, when the session's GitHub account
 * can't be put in place: the shell must not act as some other identity.
 */
export async function prepareTerminalEnvironment(
	sources: TerminalEnvSources,
	input: TerminalEnvInput,
): Promise<PreparedTerminalEnvironment> {
	const { session, kind, cwd } = input
	const agent = terminalAgent(session)
	const githubEnv = await sources.githubCredentials.prepare({
		sessionId: session.id,
		taskId: session.task_id,
		scope: terminalGithubScope(agent, kind),
	})
	let released = false
	const release = async () => {
		if (released) return
		released = true
		await sources.githubCredentials.release(session.id)
	}
	try {
		const commitEnv =
			agent === 'claude'
				? await sources.commitAttributionEnv({ sessionId: session.id, cwd }).catch((error: unknown) => {
						// The agent's commits stay attributed; the shell's just carry no trailer.
						logger.warn({ error, sessionId: session.id }, 'Task terminal starts without commit attribution')
						return {}
					})
				: {}
		const agentEnv = agentEnvironment({
			agent,
			kind,
			inheritedEnv: input.inheritedEnv,
			githubEnv,
			commitAttributionEnv: commitEnv,
			claudeOptions: { effortLevel: session.effort },
		})
		return { env: terminalEnvironment(agentEnv, cwd), agent, githubEnv, release }
	} catch (error) {
		await release()
		throw error
	}
}

/** The daemon's sources: the GithubCredentials service through its runtime, and commit attribution. */
export function daemonTerminalEnvSources(runtime: {
	runPromise<A, E>(effect: Effect.Effect<A, E, GithubCredentials>): Promise<A>
}): TerminalEnvSources {
	return {
		githubCredentials: {
			prepare: (input) =>
				runtime.runPromise(
					Effect.gen(function* () {
						const credentials = yield* GithubCredentials
						return yield* credentials.prepare(input)
					}),
				),
			release: (sessionId) =>
				runtime.runPromise(
					Effect.gen(function* () {
						const credentials = yield* GithubCredentials
						yield* credentials.release(sessionId)
					}),
				),
		},
		commitAttributionEnv: ({ sessionId, cwd }) => commitAttributionEnv(sessionId, { cwd }),
	}
}
