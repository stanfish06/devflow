import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { API_URL, DEVFLOW_HOME, REPO_ROOT } from './helpers'

export type FixtureInput = {
	type?: string
	name?: string
	role?: string
	call_id?: string
	output?: unknown
	content?: { text?: string }[] | string
}
export type FixtureReply = { tool: string; args: object } | { text: string } | null
export interface FixtureModel {
	prompt: string
	respond: (input: FixtureInput[]) => FixtureReply | Promise<FixtureReply>
}

/** Run the actual daemon and Codex CLI with a private profile, Git remote and loopback inference. */
export async function nativeFixture(userId: string, organizationId: string, model?: FixtureModel) {
	const parent = join(DEVFLOW_HOME, 'e2e', 'worker-journal')
	mkdirSync(parent, { recursive: true, mode: 0o700 })
	const run = mkdtempSync(join(parent, 'run-'))
	const profile = join(run, 'codex')
	const devHome = join(run, '.devflow')
	const repository = join(run, 'source')
	const hostId = randomUUID()
	const receipt = randomUUID()
	const remote = 'git@devflow.test:' + hostId + '.git'
	const identity = 'devflow.test/' + hostId
	const prompt = model?.prompt ?? 'Resolve issue #18 and record its receipt for ' + hostId.slice(0, 8)
	for (const directory of [profile, devHome, repository, join(run, 'logs')]) mkdirSync(directory)
	const currentCodex = join(
		process.env.CODEX_HOME ?? join(homedir(), '.codex'),
		'packages/app-server-daemon/current/bin/codex',
	)
	const fixtureBin = join(run, 'bin')
	mkdirSync(fixtureBin)
	const codex = process.env.DEVFLOW_CODEX_BIN ?? (existsSync(currentCodex) ? currentCodex : null)
	if (codex) symlinkSync(codex, join(fixtureBin, 'codex'))
	writeFileSync(join(devHome, 'host_id_worker-fixture'), hostId)
	writeFileSync(join(repository, 'issue-18.txt'), receipt + '\n')
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: repository, env: { HOME: run, PATH: process.env.PATH } })
	git('init', '-q', '-b', 'main')
	git('config', '--global', 'user.name', 'Worker fixture')
	git('config', '--global', 'user.email', 'worker@devflow.test')
	git('config', '--global', 'url.' + join(run, hostId + '.git') + '.insteadOf', remote)
	writeFileSync(join(repository, 'README.md'), '# Worker fixture\n')
	git('add', 'README.md', 'issue-18.txt')
	git('commit', '-qm', 'Initial fixture')
	git('clone', '-q', '--bare', repository, join(run, hostId + '.git'))
	git('remote', 'add', 'origin', remote)
	git('fetch', '-q', 'origin')
	git('branch', '-qu', 'origin/main')

	let recovering = false
	let holdRecoveredResponse = false
	let recoveredPrompt = ''
	let firstOutput = ''
	let commands = 0
	const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
	const firstCommand =
		'bash -c ' +
		quote('cat "$1" && printf "read\\n" >> "$2"') +
		' worker ' +
		quote('issue-18.txt') +
		' ' +
		quote(join(run, 'reads'))
	const server = createServer(async (req, res) => {
		if (req.method !== 'POST' || req.url !== '/v1/responses') {
			res.writeHead(404).end()
			return
		}
		try {
			const chunks: Buffer[] = []
			for await (const chunk of req) chunks.push(Buffer.from(chunk))
			const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: FixtureInput[] }
			const id = randomUUID()
			const input = body.input
			let reply: FixtureReply
			if (model) reply = await model.respond(input)
			else {
				const latest = input.at(-1)
				let command: string | undefined
				if (!recovering) {
					if (latest?.type === 'function_call_output') {
						firstOutput = String(latest.output)
						// Leave the model response open while the test crashes the daemon mid-turn.
						return
					}
					command = firstCommand
				} else if (latest?.type !== 'function_call_output') {
					const content = input.filter((item) => item.role === 'user').at(-1)?.content
					recoveredPrompt =
						typeof content === 'string' ? content : (content ?? []).map((part) => part.text).join('\n')
					// Derive the second command's input solely from what the replacement model receives.
					const entries: { event: { eventType: string; toolResultDetails?: { output?: string } } }[] =
						JSON.parse(recoveredPrompt.trimEnd().split('\n').at(-1) ?? '[]')
					const recorded = entries.findLast(({ event }) => event.eventType === 'tool_result')?.event
						.toolResultDetails?.output
					if (!recorded?.trim() || !recoveredPrompt.includes(prompt)) {
						res.writeHead(400).end('Recovery input is missing the assignment or a shell result')
						return
					}
					command = 'printf "%s\\n" ' + quote(recorded.trimEnd()) + ' > issue-18.resolved'
				}
				// Keep the resumed turn active until the operator's kill reaches the native agent.
				if (holdRecoveredResponse && latest?.type === 'function_call_output') return
				if (command) commands++

				reply = command
					? { tool: 'exec_command', args: { cmd: command, yield_time_ms: 10000 } }
					: { text: 'Resolved issue #18.' }
			}
			if (!reply) return
			const item =
				'tool' in reply
					? {
							type: 'function_call',
							name: reply.tool,
							call_id: id,
							id: 'fc_' + id,
							arguments: JSON.stringify(reply.args),
						}
					: {
							type: 'message',
							role: 'assistant',
							id: 'msg_' + id,
							content: [{ type: 'output_text', text: reply.text }],
						}
			const events = [
				{ type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } },
				{ type: 'response.output_item.done', output_index: 0, item },
				{
					type: 'response.completed',
					response: {
						id,
						object: 'response',
						status: 'completed',
						output: [item],
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					},
				},
			]
			res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
				events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
			)
		} catch (error) {
			appendFileSync(join(run, 'inference-errors.log'), String(error) + '\n', { mode: 0o600 })
			res.writeHead(400).end(String(error))
		}
	})
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', resolve)
	})
	const config = `model_provider = "fixture"
[model_providers.fixture]
name = "Local Responses fixture"
base_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"
wire_api = "responses"
supports_websockets = false
`
	writeFileSync(join(profile, 'config.toml'), config)
	function startDaemon() {
		const logfile = openSync(join(run, 'daemon.log'), 'a', 0o600)
		const app = new URL(API_URL)
		const sync = new URL(API_URL)
		app.hostname = app.hostname.replace(/^api\./, 'app.')
		sync.hostname = sync.hostname.replace(/^api\./, 'sync.')
		const daemon = spawn('bun', ['--no-env-file', '--bun', 'src/daemon.ts'], {
			cwd: join(REPO_ROOT, 'apps/agent-runner'),
			detached: true,
			stdio: ['ignore', logfile, logfile],
			env: {
				HOME: run,
				PATH: fixtureBin + ':' + process.env.PATH,
				SHELL: process.env.SHELL,
				USER: process.env.USER,
				LANG: 'C.UTF-8',
				CODEX_HOME: profile,
				DEVFLOW_HOME: devHome,
				DEVSTACK_ID: 'worker-fixture',
				DEVFLOW_DAEMON_API_ORIGIN: API_URL,
				DEVFLOW_DAEMON_SYNC_ORIGIN: sync.origin,
				DEVFLOW_DAEMON_APP_ORIGIN: app.origin,
				DEVFLOW_DAEMON_LOAD_CREDS: 'true',
				DEVFLOW_DAEMON_TOKEN_PRIVATE_KEY: join(DEVFLOW_HOME, 'keys/daemon-token-private.pem'),
				DEVFLOW_DAEMON_USER_ID: userId,
				DEVFLOW_DAEMON_ORGANIZATION_ID: organizationId,
				DEVFLOW_DAEMON_FORCE_LOCAL_PLUGIN: 'true',
				DEVFLOW_AGENT_SANDBOX: 'none',
				NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
				LOG_BASE: join(run, 'logs'),
				HTTP_PROXY: 'http://127.0.0.1:1',
				HTTPS_PROXY: 'http://127.0.0.1:1',
				NO_PROXY: 'localhost,127.0.0.1,.localhost',
			},
		})
		closeSync(logfile)
		const exited = new Promise<void>((resolve, reject) => {
			daemon.once('error', reject)
			daemon.once('exit', () => resolve())
		})
		return {
			daemon,
			async crash() {
				if (daemon.pid && daemon.exitCode === null && daemon.signalCode === null)
					process.kill(-daemon.pid, 'SIGKILL')
				await exited
			},
		}
	}
	return {
		run,
		profile,
		config,
		prompt,
		remote,
		identity,
		hostId,
		receipt,
		firstCommand,
		repository,
		startDaemon,
		get firstOutput() {
			return firstOutput
		},
		get recoveredPrompt() {
			return recoveredPrompt
		},
		get commands() {
			return commands
		},
		beginRecovery({ holdAfterShell = false } = {}) {
			recovering = true
			holdRecoveredResponse = holdAfterShell
		},
		close() {
			server.closeAllConnections()
			server.close()
		},
	}
}

/** Query the task's actual durable SQLite file read-only, including committed WAL entries. */
export function workerJournal(
	sessionId: string,
	selected?: string,
): { file: string; rows: { seq: number; event_type: string; payload: string }[] } | undefined {
	const root = process.env.DEVFLOW_WORKER_STATE_DIR ?? join(DEVFLOW_HOME, 'workers')
	const output = execFileSync(
		'python3',
		[
			'-c',
			`
import glob,json,sqlite3,sys
from pathlib import Path
files = [sys.argv[3]] if sys.argv[3] else glob.glob(sys.argv[1] + '/**/devflow-supervised-task-v1/*.sqlite', recursive=True)
for f in files:
    with sqlite3.connect(Path(f).as_uri() + '?mode=ro', uri=True, timeout=1) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='worker_journal'").fetchone(): continue
        db.row_factory = sqlite3.Row
        rows = [dict(r) for r in db.execute('SELECT seq,event_type,payload FROM worker_journal WHERE session_id=? ORDER BY seq', (sys.argv[2],))]
        if rows:
            print(json.dumps({'file': f, 'rows': rows}))
            break
`,
			root,
			sessionId,
			selected ?? '',
		],
		{ encoding: 'utf8' },
	)
	return output ? JSON.parse(output) : undefined
}
