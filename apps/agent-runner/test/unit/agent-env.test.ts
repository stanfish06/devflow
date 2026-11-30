import { describe, expect, it } from 'vitest'

import { agentEnvironment, claudeBaseEnv, vmGuestEnvironment } from '@/devflow/agent-env'
import { sandboxEnvironment } from '@/devflow/docker-sandbox'

const GITHUB_ENV = { GH_CONFIG_DIR: '/run/s/github/gh', GIT_CONFIG_GLOBAL: '/run/s/github/gitconfig' }
const COMMIT_ENV = { DEVFLOW_SESSION_ID: 'session-1', GIT_CONFIG_COUNT: '1' }

/** A daemon env with a bit of everything the builders sort: tools, logins, identity and secrets. */
const INHERITED = {
	PATH: '/usr/bin',
	HOME: '/home/me',
	SHELL: '/bin/zsh',
	CODEX_HOME: '/home/me/.codex',
	OPENAI_API_KEY: 'openai',
	CLAUDE_CODE_OAUTH_TOKEN: 'claude-login',
	GH_TOKEN: 'host-token',
	GIT_AUTHOR_NAME: 'Host',
	DEVFLOW_HOME: '/home/me/.devflow',
	DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: 'signing-key',
	DEVFLOW_DATABASE_URL: 'postgres://user:pw@db/x',
	UNSET: undefined,
}

const CLAUDE_DEFAULTS = {
	CLAUDE_CODE_EFFORT_LEVEL: 'high',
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
}

const SECRETS = ['DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY', 'DEVFLOW_DATABASE_URL']

const claude = (kind: 'none' | 'docker' | 'vm-shared' | 'vm-task', github: boolean) =>
	agentEnvironment({
		agent: 'claude',
		kind,
		inheritedEnv: INHERITED,
		githubEnv: github ? GITHUB_ENV : null,
		commitAttributionEnv: COMMIT_ENV,
		claudeOptions: { configDir: '/sandbox/claude' },
	})

const codex = (kind: 'none' | 'docker' | 'vm-shared' | 'vm-task', github: boolean) =>
	agentEnvironment({ agent: 'codex', kind, inheritedEnv: INHERITED, githubEnv: github ? GITHUB_ENV : null })

describe('agentEnvironment: Claude Code', () => {
	it('on the host: the SDK env as is (defaults, the daemon env, commit attribution)', () => {
		expect(claude('none', false)).toEqual({
			...CLAUDE_DEFAULTS,
			PATH: '/usr/bin',
			HOME: '/home/me',
			SHELL: '/bin/zsh',
			CODEX_HOME: '/home/me/.codex',
			OPENAI_API_KEY: 'openai',
			CLAUDE_CODE_OAUTH_TOKEN: 'claude-login',
			GH_TOKEN: 'host-token',
			GIT_AUTHOR_NAME: 'Host',
			DEVFLOW_HOME: '/home/me/.devflow',
			DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: 'signing-key',
			DEVFLOW_DATABASE_URL: 'postgres://user:pw@db/x',
			...COMMIT_ENV,
		})
	})

	it('on the host with a GitHub account: the pointers, and no host token or identity', () => {
		const env = claude('none', true)
		expect(env).toMatchObject(GITHUB_ENV)
		expect(env).not.toHaveProperty('GH_TOKEN')
		expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
	})

	it('in Docker: the sandbox allowlist, with its own config directory and HOME', () => {
		expect(claude('docker', false)).toEqual({
			...CLAUDE_DEFAULTS,
			CLAUDE_CODE_OAUTH_TOKEN: 'claude-login',
			GH_TOKEN: 'host-token',
			GIT_AUTHOR_NAME: 'Host',
			DEVFLOW_HOME: '/home/me/.devflow',
			DEVFLOW_SESSION_ID: 'session-1',
			CLAUDE_CONFIG_DIR: '/sandbox/claude',
			HOME: '/sandbox/claude/home',
		})
		expect(claude('docker', true)).toEqual({
			...CLAUDE_DEFAULTS,
			CLAUDE_CODE_OAUTH_TOKEN: 'claude-login',
			DEVFLOW_HOME: '/home/me/.devflow',
			DEVFLOW_SESSION_ID: 'session-1',
			...GITHUB_ENV,
			CLAUDE_CONFIG_DIR: '/sandbox/claude',
			HOME: '/sandbox/claude/home',
		})
	})

	it.each(['vm-shared', 'vm-task'] as const)('in a VM (%s): the Docker env minus HOME', (kind) => {
		const { HOME: _home, ...docker } = claude('docker', true)
		expect(claude(kind, true)).toEqual(docker)
		expect(claude(kind, true)).not.toHaveProperty('HOME')
	})

	it("matches what the sandbox spawners derive from the SDK's env", () => {
		const base = claudeBaseEnv({ inheritedEnv: INHERITED, commitAttributionEnv: COMMIT_ENV, githubEnv: GITHUB_ENV })
		const docker = sandboxEnvironment(base, { configDir: '/sandbox/claude', githubEnv: GITHUB_ENV })
		expect(claude('docker', true)).toEqual(docker)
		expect(claude('vm-task', true)).toEqual(vmGuestEnvironment(docker))
	})

	it("uses the session's effort", () => {
		const env = agentEnvironment({
			agent: 'claude',
			kind: 'none',
			inheritedEnv: {},
			githubEnv: null,
			claudeOptions: { effortLevel: 'low' },
		})
		expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low')
	})
})

describe('agentEnvironment: Codex', () => {
	it.each(['none', 'docker'] as const)('on the host (%s): the daemon env as is', (kind) => {
		const { UNSET: _unset, ...defined } = INHERITED
		expect(codex(kind, false)).toEqual(defined)
		const { GH_TOKEN: _token, GIT_AUTHOR_NAME: _name, ...withoutOverrides } = defined
		expect(codex(kind, true)).toEqual({ ...withoutOverrides, ...GITHUB_ENV })
	})

	it.each(['vm-shared', 'vm-task'] as const)('in a VM (%s): the Codex allowlist and the host CODEX_HOME', (kind) => {
		expect(codex(kind, false)).toEqual({
			CODEX_HOME: '/home/me/.codex',
			OPENAI_API_KEY: 'openai',
			GH_TOKEN: 'host-token',
			GIT_AUTHOR_NAME: 'Host',
			DEVFLOW_HOME: '/home/me/.devflow',
		})
		expect(codex(kind, true)).toEqual({
			CODEX_HOME: '/home/me/.codex',
			OPENAI_API_KEY: 'openai',
			DEVFLOW_HOME: '/home/me/.devflow',
			...GITHUB_ENV,
		})
	})

	it('ignores commit attribution, which Codex runs do not carry', () => {
		const env = agentEnvironment({
			agent: 'codex',
			kind: 'none',
			inheritedEnv: { PATH: '/bin' },
			githubEnv: null,
			commitAttributionEnv: COMMIT_ENV,
		})
		expect(env).toEqual({ PATH: '/bin' })
	})
})

describe("agentEnvironment keeps devflow's own secrets out of every sandbox", () => {
	it.each(['docker', 'vm-shared', 'vm-task'] as const)('%s', (kind) => {
		const sandboxed = [claude(kind, false), claude(kind, true)]
		// Codex runs on the host for a Docker task, so only its VM env is sandboxed.
		if (kind !== 'docker') sandboxed.push(codex(kind, false), codex(kind, true))
		for (const env of sandboxed) for (const secret of SECRETS) expect(env).not.toHaveProperty(secret)
	})
})
