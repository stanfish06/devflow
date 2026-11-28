/**
 * devflow agent sandbox: run each Claude Code process in a Docker container instead of on the host.
 *
 * Plugged into the Agent SDK through `spawnClaudeCodeProcess`, so the SDK's stream-json protocol,
 * hooks, permission callbacks and in-process MCP servers keep working over the container's stdio.
 * Every host path the CLI needs (worktree, task artifacts, plugin directories, the repository's
 * git directory, files named in the CLI arguments) is bind-mounted at the same path, so arguments
 * and tool output need no path rewriting. On macOS, Colima shares only $HOME with its VM, which
 * covers every devflow path.
 *
 * Isolation: the container sees only those mounts and its own Claude config directory
 * (DEVFLOW_HOME/sandbox/claude, not ~/.claude), and receives only allowlisted environment
 * variables, so daemon secrets (database URL, token signing key) never enter it.
 *
 * Used for tasks whose sandbox is `docker` (see agent-sandbox.ts); `vm` tasks use vm-sandbox.ts.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { Duplex } from 'node:stream'

import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'

import { withGithubEnvironment, type GithubEnv } from '@/effects/services/github-credentials/credential-files'
import logger from '@/logger'

export function isDockerSandboxEnabled(): boolean {
	return process.env.DEVFLOW_AGENT_SANDBOX === 'docker'
}

const IMAGE = process.env.DEVFLOW_AGENT_IMAGE ?? 'devflow-agent:latest'
const CONTAINER_LABEL = 'devflow.agent=1'
/** The task a container's agent works on, so the task browser can dial into it. */
const TASK_LABEL = 'devflow.task'

export function sandboxClaudeConfigDir(): string {
	return join(process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'), 'sandbox', 'claude')
}

// Environment passed into the container: Claude Code / SDK settings, Anthropic auth, git identity
// devflow session metadata, GH_TOKEN for the PR stage, and the two pointers at a session's GitHub
// credential directory. Everything else stays out.
const ENV_ALLOW =
	/^(CLAUDE_|ANTHROPIC_|ENABLE_TOOL_SEARCH$|MCP_|GIT_(AUTHOR|COMMITTER)_|DEVFLOW_|DISABLE_|MAX_THINKING_TOKENS$|BASH_|GH_TOKEN$|GH_CONFIG_DIR$|GIT_CONFIG_GLOBAL$)/

/**
 * devflow's own secrets that share the DEVFLOW_ prefix: the daemon's token signing key, and URLs that
 * can carry credentials (test database URLs embed a password).
 * They never enter a sandbox, whatever else of DEVFLOW_ does.
 */
export const DEVFLOW_SECRET_ENV = /^DEVFLOW_.*(KEY|TOKEN|SECRET|PASSWORD|JWK|CREDS|URL|DSN)/

/** The two variables only a session's own credential directory may set inside the container. */
const GITHUB_CREDENTIAL_POINTERS = ['GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL'] as const

/** Drop paths nested inside another mount; Docker would mount both, the outer one is enough. */
export function outermost(paths: Iterable<string>): string[] {
	const sorted = [...new Set(paths)].sort((a, b) => a.length - b.length)
	const kept: string[] = []
	for (const path of sorted) {
		if (!kept.some((parent) => path === parent || !relative(parent, path).startsWith('..'))) kept.push(path)
	}
	return kept
}

function gitCommonDir(cwd: string): string | undefined {
	const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
		cwd,
		encoding: 'utf8',
	})
	const dir = result.status === 0 ? result.stdout.trim() : ''
	return dir.length > 0 ? dir : undefined
}

/** The docker CLI needs the host's PATH, HOME (for its context config) and DOCKER_* settings. */
function dockerCliEnvironment(): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('DOCKER_'))),
	}
}

/** `docker run` arguments for an agent container named `name`; mounts must already exist. */
export function sandboxRunArgs(input: {
	readonly name: string
	readonly cwd: string
	readonly mounts: readonly string[]
	readonly env: Record<string, string>
	readonly command: readonly string[]
	readonly taskId?: string | null
}): string[] {
	const uid = process.getuid?.() ?? 1000
	const gid = process.getgid?.() ?? 1000
	const labels = ['--label', CONTAINER_LABEL]
	if (input.taskId) labels.push('--label', `${TASK_LABEL}=${input.taskId}`)
	return [
		'run',
		'--rm',
		'-i',
		'--name',
		input.name,
		...labels,
		'--user',
		`${uid}:${gid}`,
		'--workdir',
		input.cwd,
		...input.mounts.flatMap((path) => ['--volume', `${path}:${path}`]),
		// `-e KEY` copies the value from the docker CLI's environment, keeping secrets off argv.
		...Object.keys(input.env).flatMap((key) => ['--env', key]),
		IMAGE,
		...input.command,
	]
}

/**
 * Start `command` in a sandbox container with `mounts` at their host paths and only `env` passed
 * in. Returns the docker CLI child (stdio piped) and a function that stops the container.
 */
export function runInSandbox(input: {
	readonly label: string
	readonly cwd: string
	readonly mounts: readonly (string | undefined)[]
	readonly env: Record<string, string>
	readonly command: readonly string[]
	/** Labels the container with its task, for the task browser's network bridge. */
	readonly taskId?: string | null
}): { readonly child: ChildProcess; readonly stop: () => void } {
	const mounts = outermost(input.mounts.filter((path): path is string => !!path && existsSync(path)))
	const name = `devflow-agent-${randomUUID().slice(0, 12)}`
	const dockerArgs = sandboxRunArgs({ ...input, name, mounts })
	logger.info({ container: name, mounts, cwd: input.cwd }, `Starting ${input.label} in the devflow Docker sandbox`)
	const child = spawn('docker', dockerArgs, {
		env: { ...input.env, ...dockerCliEnvironment() },
		stdio: ['pipe', 'pipe', 'pipe'],
	})
	// Killing the docker CLI does not stop the container; stop it by name.
	const stop = () => {
		spawnSync('docker', ['kill', name], { stdio: 'ignore' })
	}
	return { child, stop }
}

/**
 * The environment a sandboxed Claude Code process gets: the allowlisted part of `env`, then its own
 * config directory and HOME.
 *
 * With a session GitHub account (`githubEnv`), the container acts only as that account: the
 * pointers come from `githubEnv` alone and every variable that would override them is dropped. With
 * none, the pointers are dropped instead, so a host-login session gets exactly the variables it
 * always did.
 */
export function sandboxEnvironment(
	env: Readonly<Record<string, string | undefined>>,
	input: { readonly configDir: string; readonly githubEnv: GithubEnv | null },
): Record<string, string> {
	const allowed: Record<string, string> = {}
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && ENV_ALLOW.test(key) && !DEVFLOW_SECRET_ENV.test(key)) allowed[key] = value
	}
	const result: Record<string, string> =
		input.githubEnv === null
			? Object.fromEntries(
					Object.entries(allowed).filter(
						([key]) => !(GITHUB_CREDENTIAL_POINTERS as readonly string[]).includes(key),
					),
				)
			: withGithubEnvironment(allowed, input.githubEnv)
	result.CLAUDE_CONFIG_DIR = input.configDir
	result.HOME = join(input.configDir, 'home')
	return result
}

/** Host paths the session's GitHub credential directory needs mounted (at the same paths). */
export function githubCredentialMounts(githubEnv: GithubEnv | null): string[] {
	return githubEnv === null ? [] : [githubEnv.GH_CONFIG_DIR, dirname(githubEnv.GIT_CONFIG_GLOBAL)]
}

/** What a sandboxed Claude Code process is started with: its working directory, mounts and env. */
export function sandboxLaunch(
	options: Pick<SpawnOptions, 'cwd' | 'args' | 'env'>,
	input: {
		readonly cwd: string
		readonly mountPaths: readonly (string | undefined)[]
		readonly githubEnv?: GithubEnv | null
	},
): { readonly cwd: string; readonly mounts: (string | undefined)[]; readonly env: Record<string, string> } {
	const cwd = options.cwd ?? input.cwd
	const configDir = sandboxClaudeConfigDir()
	mkdirSync(join(configDir, 'home'), { recursive: true })
	const githubEnv = input.githubEnv ?? null

	const mounts = [
		...sandboxMountPaths({ cwd, mountPaths: input.mountPaths, githubEnv }),
		...argumentPaths(options.args),
	]
	return { cwd, mounts, env: sandboxEnvironment(options.env, { configDir, githubEnv }) }
}

/**
 * Host paths every sandboxed agent needs at the same path: its working directory, the sandbox's Claude
 * config, `mountPaths`, the session's GitHub credentials and the repository's shared git directory.
 */
export function sandboxMountPaths(input: {
	readonly cwd: string
	readonly mountPaths: readonly (string | undefined)[]
	readonly githubEnv: GithubEnv | null
}): (string | undefined)[] {
	return [
		input.cwd,
		sandboxClaudeConfigDir(),
		...input.mountPaths,
		...githubCredentialMounts(input.githubEnv),
		gitCommonDir(input.cwd),
		// Sibling worktrees of a multi-repository task: git follows each one's .git file to its own repository.
		...input.mountPaths.map((path) => (path && isLinkedWorktree(path) ? gitCommonDir(path) : undefined)),
	]
}

/** A linked worktree has a .git file (pointing at its repository) rather than a .git directory. */
function isLinkedWorktree(path: string): boolean {
	const dotGit = join(path, '.git')
	return existsSync(dotGit) && statSync(dotGit).isFile()
}

/** Plugin directories, settings and MCP config files appear as absolute paths in the CLI args. */
export function argumentPaths(args: readonly string[]): string[] {
	const paths: string[] = []
	for (const arg of args) {
		for (const piece of arg.split('=')) {
			if (isAbsolute(piece) && existsSync(piece)) {
				paths.push(statSync(piece).isDirectory() ? piece : dirname(piece))
			}
		}
	}
	return paths
}

export function createDockerSandboxSpawner(input: {
	readonly cwd: string
	readonly mountPaths: readonly (string | undefined)[]
	/** The session's GitHub credential directory, mounted and pointed at; null keeps the host login. */
	readonly githubEnv?: GithubEnv | null
	readonly taskId?: string | null
}): (options: SpawnOptions) => SpawnedProcess {
	return (options) => {
		const { cwd, mounts, env } = sandboxLaunch(options, input)

		const { child, stop } = runInSandbox({
			label: 'Claude Code',
			cwd,
			mounts,
			env,
			command: ['claude', ...options.args],
			taskId: input.taskId,
		})
		child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[sandbox] ${chunk.toString()}`))
		options.signal?.addEventListener('abort', stop, { once: true })
		const kill = child.kill.bind(child)
		child.kill = (signal?: NodeJS.Signals | number) => {
			stop()
			return kill(signal)
		}
		return child as unknown as SpawnedProcess
	}
}

/** Git directory shared by all worktrees of the repository at `cwd` (mounted so commits work). */
export { gitCommonDir }

/**
 * Remove agent containers left by a daemon that died without cleaning up (run at startup). Any
 * project can pick the Docker sandbox, so this runs whenever a docker CLI answers.
 */
export function removeStaleSandboxContainers(): void {
	const listed = spawnSync('docker', ['ps', '-aq', '--filter', `label=${CONTAINER_LABEL}`], { encoding: 'utf8' })
	if (listed.status !== 0 || typeof listed.stdout !== 'string') return
	const ids = listed.stdout.split('\n').filter(Boolean)
	if (ids.length === 0) return
	spawnSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' })
	logger.info({ count: ids.length }, 'Removed stale devflow sandbox containers')
}

/** Runs the docker CLI and collects its output. */
export type DockerRunner = (args: readonly string[]) => Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>

const runDocker: DockerRunner = (args) =>
	new Promise((resolve) => {
		const child = spawn('docker', args, { env: dockerCliEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] })
		let stdout = ''
		let stderr = ''
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString()
		})
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString()
		})
		// A missing docker CLI emits error (ENOENT) and may never emit close.
		child.once('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }))
		child.once('close', (code) => resolve({ code, stdout, stderr }))
	})

/**
 * The newest running agent container of a task, or null when none runs. Containers live as long as
 * their Claude Code process, so the answer changes as sessions start and end.
 */
export async function liveAgentContainer(taskId: string, docker: DockerRunner = runDocker): Promise<string | null> {
	const listed = await docker([
		'ps',
		'--quiet',
		'--no-trunc',
		'--filter',
		`label=${CONTAINER_LABEL}`,
		'--filter',
		`label=${TASK_LABEL}=${taskId}`,
	])
	if (listed.code !== 0) throw new Error(`docker ps failed: ${listed.stderr.trim() || listed.code}`)
	// Newest first.
	return listed.stdout.split('\n').find((line) => line.trim() !== '') ?? null
}

/** Marks the dial script's stderr line that names a connection error code (ECONNREFUSED, ...). */
const DIAL_ERROR_PREFIX = 'devflow-dial:'

/**
 * Runs in the container with the agent image's Node: connects to argv host:port, writes one NUL
 * byte once connected, then pipes stdin and stdout to the connection. A failure prints its code.
 */
const DIAL_SCRIPT = [
	"const s=require('net').connect({host:process.argv[1],port:Number(process.argv[2])});",
	"s.setTimeout(10000,()=>s.destroy(Object.assign(new Error('timed out'),{code:'ETIMEDOUT'})));",
	"s.once('connect',()=>{s.setTimeout(0);process.stdout.write('\\0');process.stdin.pipe(s);s.pipe(process.stdout)});",
	`s.once('error',e=>{process.stderr.write('${DIAL_ERROR_PREFIX}'+(e.code||'EUNKNOWN')+'\\n');process.exit(1)});`,
	"s.once('close',()=>process.stdout.write('',()=>process.exit(0)));",
	"process.stdout.on('error',()=>process.exit(0));",
].join('')

/** `docker exec` arguments that open a TCP connection from inside `container`. */
export function execDialArgs(container: string, host: string, port: number): string[] {
	// `--` ends Node's options, so a host can never be read as one.
	return ['exec', '-i', container, 'node', '-e', DIAL_SCRIPT, '--', host, String(port)]
}

/** A dial failure; `code` is the connection error inside the container, or EDOCKEREXEC when docker itself failed. */
export class DockerDialError extends Error {
	constructor(
		message: string,
		readonly code: string,
	) {
		super(message)
	}
}

const DIAL_TIMEOUT_MS = 15_000

/** The connection a dial child carries, after its NUL marker; ending or destroying it ends the child. */
function childConnection(child: ChildProcess, first: Buffer): Duplex {
	const { stdin, stdout } = child
	if (!stdin || !stdout) throw new Error('docker exec started without piped stdio')
	const connection = new Duplex({
		read() {
			stdout.resume()
		},
		write(chunk: Buffer, _encoding, callback) {
			stdin.write(chunk, callback)
		},
		final(callback) {
			stdin.end(callback)
		},
		destroy(error, callback) {
			stdout.destroy()
			stdin.destroy()
			if (child.exitCode === null && child.signalCode === null) child.kill()
			callback(error)
		},
	})
	if (first.length > 0) connection.push(first)
	stdout.on('data', (chunk: Buffer) => {
		if (!connection.push(chunk)) stdout.pause()
	})
	stdout.once('end', () => connection.push(null))
	stdout.on('error', (error) => connection.destroy(error))
	stdin.on('error', (error) => connection.destroy(error))
	stdout.resume()
	return connection
}

/**
 * A TCP connection to `host:port` opened from inside `container`, so `localhost` is the
 * container's. Each connection is one `docker exec` of the image's Node.
 */
export function execDial(
	container: string,
	host: string,
	port: number,
	spawnProcess: typeof spawn = spawn,
): Promise<Duplex> {
	return new Promise((resolve, reject) => {
		const child = spawnProcess('docker', execDialArgs(container, host, port), {
			env: dockerCliEnvironment(),
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		let settled = false
		let stderr = ''
		const fail = (error: DockerDialError) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			child.kill()
			reject(error)
		}
		const timer = setTimeout(
			() => fail(new DockerDialError(`Connecting to ${host}:${port} in the container timed out`, 'ETIMEDOUT')),
			DIAL_TIMEOUT_MS,
		)
		child.stderr?.on('data', (chunk: Buffer) => {
			if (stderr.length < 4_096) stderr += chunk.toString()
		})
		const onFirst = (chunk: Buffer) => {
			child.stdout?.off('data', onFirst)
			child.stdout?.pause()
			if (settled) return
			if (chunk[0] !== 0) {
				fail(new DockerDialError('The dial script in the container answered unexpectedly', 'EDOCKEREXEC'))
				return
			}
			settled = true
			clearTimeout(timer)
			resolve(childConnection(child, chunk.subarray(1)))
		}
		child.stdout?.on('data', onFirst)
		child.once('error', (error) => fail(new DockerDialError(`Could not run docker: ${error.message}`, 'EDOCKEREXEC')))
		// After stdout closed, so a marker that arrived is read first.
		child.once('close', (code) => {
			const reported = new RegExp(`${DIAL_ERROR_PREFIX}(\\w+)`).exec(stderr)?.[1]
			fail(
				reported
					? new DockerDialError(`Connecting to ${host}:${port} in the container failed: ${reported}`, reported)
					: new DockerDialError(
							`docker exec failed (${code ?? 'killed'}): ${stderr.trim() || 'no output'}`,
							'EDOCKEREXEC',
						),
			)
		})
	})
}
