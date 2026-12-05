import { equal, ok } from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { openSync, closeSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { $ } from 'bun'

import { transcriptRecords } from './transcript-records'

type Options = {
	run: string
	port: string
	claudeSdk?: boolean
	live: boolean
	start: (label: string) => Bun.Subprocess
}
function messageText(content: unknown): string {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
}

export async function verifyCodex({ run, port, start, claudeSdk = false, live }: Options) {
	const jobId = crypto.randomUUID()
	const endpoint = `http://127.0.0.1:${port}/jobs/${jobId}`
	const agentName = claudeSdk ? 'Claude SDK' : 'Codex'
	const home = join(run, 'codex-home')
	if (!live) await mkdir(home)
	const script = join(run, 'count.sh')
	const readState = join(run, 'read-state.sh')
	await Bun.write(
		readState,
		`set -eu
lease=$(< "$DEVFLOW_COUNTER_LEASE_FILE")
curl -H @- -fsS --max-time 2 "$1/state" <<< "X-Step-Lease: $lease"
`,
	)
	await Bun.write(
		script,
		`set -eu
[[ $# == 2 && $1 =~ ^([1-9][0-9]?|100)$ ]] || exit 2
lease=$(< "$DEVFLOW_COUNTER_LEASE_FILE")
for ((i=10#$1;i<=100;i++)); do
  curl -H @- -fsS --max-time 2 -X PUT -d "$i" "$2/commit" <<< "X-Step-Lease: $lease"
  echo
  sleep 0.1
done
`,
	)

	const token = crypto.randomUUID()
	const session = crypto.randomUUID()
	const headers = { authorization: 'Bearer ' + token }
	const initial = `Count from 1 through 100. Check state with bash ${$.escape(readState)} ${endpoint}, then run bash ${$.escape(script)} START ${endpoint} using the next number. On interruption wait for resume.`
	let restoredInput = false
	const firstTurn = crypto.randomUUID()
	// Dispatch a first-turn shell now, then release it after the recovered agent reads its checkpoint.
	const delayed = live
		? undefined
		: Bun.spawn(
				[
					'bash',
					'-ec',
					`read -r next
lease=$(< "$DEVFLOW_COUNTER_LEASE_FILE")
curl -sS --max-time 2 -H @- -o /dev/null -w '%{http_code}' -X PUT -d "$next" "$1/commit" <<< "X-Step-Lease: $lease"`,
					'delayed-commit',
					endpoint,
				],
				{
					cwd: run,
					env: { ...process.env, DEVFLOW_COUNTER_LEASE_FILE: join(run, 'lease-' + firstTurn) },
					stdin: 'pipe',
					stdout: 'pipe',
					stderr: 'pipe',
				},
			)
	let staleRejected = false
	// A local Responses API fixture substitutes for inference only. Codex executes the shell tool.
	let server:
		| {
				exitCode: number | null
				signalCode: number | NodeJS.Signals | null
				exited: Promise<unknown>
				kill(signal?: NodeJS.Signals): unknown
		  }
		| undefined
	let spawnError: Error | undefined
	let failed = false
	let worker: Bun.Subprocess | undefined
	let provider: ReturnType<typeof Bun.serve> | undefined
	try {
		provider = live
			? undefined
			: Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					async fetch(req) {
						const input = (await req.json()).input
						const userTurns = input.filter((msg: { role?: string }) => msg.role === 'user')
						const resumed = messageText(userTurns.at(-1)?.content) === 'resume'
						if (
							resumed &&
							userTurns.some((turn: { content: unknown }) => messageText(turn.content).includes(initial))
						)
							restoredInput = true
						const latest = input.at(-1)
						const state =
							latest.type === 'function_call_output' &&
							String(latest.output).match(/"last_committed"\s*:\s*(\d+)/)
						if (resumed && state && delayed && !staleRejected) {
							delayed.stdin.write(String(Number(state[1]) + 1) + '\n')
							delayed.stdin.end()
							equal(await delayed.exited, 0)
							equal(await new Response(delayed.stdout).text(), '409', 'Previous turn used the new lease')
							staleRejected = true
						}
						const command = state
							? `bash ${$.escape(script)} ${Number(state[1]) + 1} ${endpoint}`
							: latest.type === 'function_call_output'
								? null
								: `bash ${$.escape(readState)} ${endpoint}`
						const id = crypto.randomUUID()
						const item = command
							? {
									type: 'function_call',
									name: 'exec_command',
									call_id: id,
									id: 'fc_' + id,
									arguments: JSON.stringify({ cmd: command, yield_time_ms: 10000 }),
								}
							: {
									type: 'message',
									role: 'assistant',
									id: 'msg_' + id,
									content: [{ type: 'output_text', text: 'Done.' }],
								}
						const events = [
							{
								type: 'response.created',
								response: { id, object: 'response', status: 'in_progress', output: [] },
							},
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
						return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
							headers: { 'content-type': 'text/event-stream' },
						})
					},
				})
		const rpcPort = Number((claudeSdk ? process.env.DEVFLOW_CLAUDE_PORT : process.env.DEVFLOW_CODEX_PORT) ?? 48742)
		if (provider)
			await Bun.write(
				join(home, 'config.toml'),
				`model = "gpt-5.1-codex"\nmodel_provider = "fixture"\n[sandbox_workspace_write]\nnetwork_access = true\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${provider.port}/v1"\nwire_api = "responses"\nsupports_websockets = false\n`,
			)
		const config = await Bun.file(join(import.meta.dir, 'workerd.capnp')).text()
		await Bun.write(
			join(run, 'workerd.capnp'),
			config
				.replace('RUNNER_PORT', String(rpcPort))
				.replace(
					'bindings = [',
					`bindings = [(name = "JOB", text = "${jobId}"), (name = "TOKEN", text = "${token}"), (name = "SDK_SESSION", text = "${session}"), (name = "AGENT", text = "${claudeSdk ? 'claude-sdk' : 'codex'}"),`,
				),
		)
		// The managed daemon may be newer than the standalone CLI on PATH.
		const managed = join(
			process.env.CODEX_HOME || join(homedir(), '.codex'),
			'packages/app-server-daemon/current/bin/codex',
		)
		const executable = process.env.DEVFLOW_CODEX_BIN || (live && Bun.which(managed)) || 'codex'
		if (!claudeSdk) console.log('Codex executable:', executable)
		function launch(label: string) {
			if (claudeSdk) {
				const log = openSync(join(run, label + '.sdk.log'), 'w', 0o600)
				let proc: ChildProcess
				try {
					proc = spawn(process.execPath, [join(import.meta.dir, 'claude-sdk-host.ts'), String(rpcPort)], {
						cwd: run,
						env: {
							...process.env,
							PROTOTYPE_SDK_SESSION: session,
							PROTOTYPE_TOKEN: token,
							PROTOTYPE_JOB: jobId,
						},
						detached: true,
						stdio: ['ignore', log, log],
					})
				} finally {
					closeSync(log)
				}
				const exited = new Promise<void>((resolve) => {
					proc.once('exit', () => resolve())
					proc.once('error', (error) => {
						spawnError = error
						resolve()
					})
				})
				return {
					get exitCode() {
						return proc.exitCode
					},
					get signalCode() {
						return proc.signalCode
					},
					exited,
					kill(signal: NodeJS.Signals = 'SIGTERM') {
						if (proc.pid) process.kill(-proc.pid, signal)
					},
				}
			}
			const modelArgs = live ? [] : ['-c', 'model_reasoning_effort="low"']
			return Bun.spawn(
				[
					executable,
					'app-server',
					'-c',
					'sandbox_workspace_write.network_access=true',
					...modelArgs,
					'--listen',
					`ws://127.0.0.1:${rpcPort}`,
				],
				{
					cwd: run,
					env: live ? process.env : { ...process.env, CODEX_HOME: home },
					stdout: Bun.file(join(run, label + '.codex.stdout')),
					stderr: Bun.file(join(run, label + '.codex.stderr')),
				},
			)
		}
		server = launch('first')
		worker = start('first')
		async function inspect() {
			const r = await fetch(endpoint + '/inspect', { headers, signal: AbortSignal.timeout(2000) })
			equal(r.status, 200)
			return r.json()
		}
		async function ready() {
			for (let i = 0; i < 100; i++) {
				if (spawnError) throw spawnError
				if (
					server?.exitCode !== null ||
					server?.signalCode !== null ||
					worker?.exitCode !== null ||
					worker?.signalCode !== null
				)
					throw new Error('Startup failed: ' + run)
				try {
					const s = await Bun.connect({
						hostname: '127.0.0.1',
						port: rpcPort,
						socket: { data() {}, error() {} },
					})
					s.end()
					return await inspect()
				} catch {
					await Bun.sleep(50)
				}
			}
			throw new Error('Startup timeout')
		}
		async function turn(message: string, turnId: string, lease: string) {
			await writeFile(join(run, 'lease-' + turnId), lease, { flag: 'wx', mode: 0o600 })
			const response = await fetch(endpoint + '/turn', {
				headers,
				method: 'POST',
				body: JSON.stringify({ message, lease, turnId }),
				signal: AbortSignal.timeout(90000),
			})
			if (!response.ok) throw new Error(await response.text())
			return response.json()
		}
		await ready()
		let ended = false,
			reason = ''
		const first = turn(initial, firstTurn, crypto.randomUUID())
			.catch((e) => {
				reason = String(e)
			})
			.finally(() => {
				ended = true
			})
		const cut = randomInt(25, 65),
			deadline = Date.now() + 60000
		let heartbeat = 0
		while ((await inspect()).last < cut) {
			if (ended || Date.now() > deadline) throw new Error('First turn ended before cutoff: ' + reason)
			if (Date.now() > heartbeat) {
				console.log('Waiting for ' + agentName + ' shell output')
				heartbeat = Date.now() + 5000
			}
			await Bun.sleep(50)
		}
		// The native sandbox can give Bash a different PID namespace. Identify its host PID before the crash.
		const processes = Bun.spawnSync(['ps', '-axo', 'pid=,comm=,args=', '-ww'])
		equal(processes.exitCode, 0)
		const shell = processes.stdout
			.toString()
			.split('\n')
			.find((line) => {
				const fields = line.trim().split(/\s+/)
				return fields[1]?.split('/').at(-1) === 'bash' && line.includes(script) && line.includes(endpoint)
			})
		ok(shell, 'Could not identify the counting shell on the host')
		const pid = Number(shell.trim().split(/\s+/)[0])
		worker.kill('SIGKILL')
		server.kill('SIGKILL')
		await Promise.all([worker.exited, server.exited, first])
		equal(worker.signalCode, 'SIGKILL')
		equal(server.signalCode, 'SIGKILL')
		ok(Number.isSafeInteger(pid) && pid > 1, 'Missing counting shell PID')
		const childEnded = () => {
			const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)])
				.stdout.toString()
				.trim()
			return !state || state.startsWith('Z')
		}
		const childDeadline = Date.now() + 5000
		while (!childEnded() && Date.now() < childDeadline) await Bun.sleep(50)
		ok(childEnded(), 'The counting shell survived the interrupted turn')
		server = launch('second')
		worker = start('second')
		const before = await ready()
		await Bun.write(join(run, 'before-resume.json'), JSON.stringify(before, null, 2))
		const secondTurn = crypto.randomUUID()
		const result = await turn('resume', secondTurn, crypto.randomUUID())
		equal(result.thread, before.thread ?? before.candidate)
		const after = await inspect()
		equal(after.last, 100)
		if (!live) {
			ok(restoredInput, 'Native Codex must restore the first instruction into model input')
			ok(staleRejected, 'The delayed first-turn shell must fail to commit the next valid number')
		}
		ok(
			after.reads
				.slice(before.reads.length)
				.some(
					(read: { last_committed: number; turn_id: string }) =>
						read.turn_id === secondTurn && read.last_committed === before.last,
				),
		)
		await Bun.write(join(run, 'after-resume.json'), JSON.stringify(after, null, 2))
		const transcript = await Bun.file(after.transcript).text()
		const messages = [...transcriptRecords(transcript)].flatMap((row) => {
			if (row.type === 'user' && !row.isMeta) return [messageText(row.message?.content)]
			if (row.type === 'response_item' && row.payload?.role === 'user') return [messageText(row.payload.content)]
			return []
		})
		ok(
			messages.some((text) => text.includes(initial)),
			'Missing original task from native transcript',
		)
		ok(messages.includes('resume'), 'Missing resume message in native transcript')
		if (claudeSdk) {
			const evidence = Bun.spawnSync([join(import.meta.dir, 'show-resume-evidence.sh'), after.transcript])
			if (evidence.exitCode !== 0) throw new Error(evidence.stderr.toString())
			console.log(evidence.stdout.toString().trimEnd())
		}
		console.log(`Reopened native ${agentName} session ${result.thread}; state read ${before.last}; finished 100.`)
	} catch (error) {
		failed = true
		throw error
	} finally {
		const cleanup = await Promise.allSettled([
			provider?.stop(true),
			...[server, worker, delayed].map(async (proc) => {
				if (!proc) return
				if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
				await proc.exited
			}),
		])
		const failure = cleanup.find((outcome) => outcome.status === 'rejected')
		if (failure && !failed) throw failure.reason
	}
}
