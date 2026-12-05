import { equal, ok } from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { openSync, closeSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

type Options = { run: string; port: string; claudeSdk?: boolean; start: (label: string) => Bun.Subprocess }
export async function verifyCodex({ run, port, start, claudeSdk = false }: Options) {
	const endpoint = `http://127.0.0.1:${port}/jobs/${crypto.randomUUID()}`
	const live = claudeSdk || process.argv.includes('--live')
	const agentName = claudeSdk ? 'Claude SDK' : 'Codex'
	const home = join(run, 'codex-home')
	if (!live) await mkdir(home)
	const script = join(run, 'count.sh')
	await Bun.write(
		script,
		'set -eu\nfor ((i=$1;i<=100;i++)); do curl -fsS --max-time 2 -X PUT -d "$i" "$2/commit" || exit 1; echo; sleep 0.1; done\n',
	)
	const initial = `Count from 1 through 100. Check ${endpoint}/state with curl, then run bash ${script} START ${endpoint} using the next number. On interruption wait for resume.`
	let restoredInput = false
	// A local Responses API fixture substitutes for inference only. Codex executes the shell tool.
	const provider = live
		? undefined
		: Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				async fetch(req) {
					const input = (await req.json()).input
					const userTurns = input.filter((msg: { role?: string }) => msg.role === 'user')
					const resumed = JSON.stringify(userTurns.at(-1)).includes('"resume"')
					if (resumed && JSON.stringify(userTurns).includes(initial)) restoredInput = true
					const latest = input.at(-1)
					const state =
						latest.type === 'function_call_output' &&
						String(latest.output).match(/"last_committed"\s*:\s*(\d+)/)
					const command = state
						? `bash ${script} ${Number(state[1]) + 1} ${endpoint}`
						: latest.type === 'function_call_output'
							? null
							: `curl -fsS ${endpoint}/state`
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
			.replace('bindings = [', claudeSdk ? 'bindings = [(name = "AGENT", text = "claude-sdk"),' : 'bindings = ['),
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
					env: process.env,
					detached: true,
					stdio: ['ignore', log, log],
				})
			} finally {
				closeSync(log)
			}
			const exited = new Promise<void>((resolve, reject) => {
				proc.once('exit', () => resolve())
				proc.once('error', reject)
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
	let server = launch('first'),
		worker = start('first')
	async function inspect() {
		const r = await fetch(endpoint + '/inspect')
		equal(r.status, 200)
		return r.json()
	}
	async function ready() {
		for (let i = 0; i < 100; i++) {
			if (server.exitCode !== null || worker.exitCode !== null) throw new Error('Startup failed: ' + run)
			try {
				const s = await Bun.connect({ hostname: '127.0.0.1', port: rpcPort, socket: { data() {}, error() {} } })
				s.end()
				return await inspect()
			} catch {
				await Bun.sleep(50)
			}
		}
		throw new Error('Startup timeout')
	}
	async function turn(message: string) {
		const response = await fetch(endpoint + '/turn', {
			method: 'POST',
			body: JSON.stringify({ message }),
			signal: AbortSignal.timeout(90000),
		})
		if (!response.ok) throw new Error(await response.text())
		return response.json()
	}
	try {
		await ready()
		let ended = false,
			reason = ''
		const first = turn(initial)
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
		worker.kill('SIGKILL')
		server.kill('SIGKILL')
		await Promise.all([worker.exited, server.exited, first])
		equal(worker.signalCode, 'SIGKILL')
		equal(server.signalCode, 'SIGKILL')
		await Bun.sleep(350)
		server = launch('second')
		worker = start('second')
		const before = await ready()
		await Bun.write(join(run, 'before-resume.json'), JSON.stringify(before, null, 2))
		const result = await turn('resume')
		equal(result.thread, before.thread)
		const after = await inspect()
		equal(after.last, 100)
		if (!live) ok(restoredInput, 'Native Codex must restore the first instruction into model input')
		ok(
			after.reads
				.slice(before.reads.length)
				.some((read: { last_committed: number }) => read.last_committed === before.last),
		)
		await Bun.write(join(run, 'after-resume.json'), JSON.stringify(after, null, 2))
		const transcript = await Bun.file(after.transcript).text()
		ok(transcript.includes(initial), 'Missing original task from native transcript')
		ok(transcript.includes('"resume"'), 'Missing resume message in native transcript')
		if (claudeSdk) {
			const evidence = Bun.spawnSync([join(import.meta.dir, 'show-resume-evidence.sh'), after.transcript])
			if (evidence.exitCode !== 0) throw new Error(evidence.stderr.toString())
			console.log(evidence.stdout.toString().trimEnd())
		}
		console.log(`Reopened native ${agentName} session ${result.thread}; state read ${before.last}; finished 100.`)
	} finally {
		for (const proc of [server, worker]) if (proc.exitCode === null && proc.signalCode === null) proc.kill()
		await Promise.all([server.exited, worker.exited])
		await provider?.stop(true)
	}
}
