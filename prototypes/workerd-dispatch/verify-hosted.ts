import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { join } from 'node:path'

type Entry =
	| { role: 'user'; content: string }
	| { role: 'assistant'; content: { tool: string; start?: number; end?: number; call_id: string } }
	| { role: 'tool'; content: { call_id: string; status?: string; last_committed?: number } }
type Snapshot = { last: number; numbers: number[]; history: Entry[] }
type Options = { run: string; port: string; live: boolean; start: (label: string) => Bun.Subprocess }

export async function verifyHosted({ run, port, live, start }: Options) {
	const job = crypto.randomUUID()
	const endpoint = `http://127.0.0.1:${port}/jobs/${job}`
	const cut = randomInt(30, 71)
	let calls = 0
	let child: Bun.Subprocess | undefined
	const processes = new Set<Bun.Subprocess>()
	const token = crypto.randomUUID()
	const headers = { Authorization: 'Bearer ' + token }
	function host() {
		const counts = new Map<string, { start: number; end: number; exited: Promise<number> }>()
		return Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			idleTimeout: 120,
			async fetch(request) {
				if (request.headers.get('authorization') !== headers.Authorization)
					return new Response(null, { status: 401 })
				const path = new URL(request.url).pathname
				if (request.method !== 'POST' || (path !== '/model' && path !== '/count'))
					return new Response(null, { status: 404 })
				const body = await request.json().catch(() => null)
				if (!body || typeof body !== 'object') return new Response(null, { status: 400 })
				if (path === '/count') {
					if (
						body.job !== job ||
						typeof body.call_id !== 'string' ||
						!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.call_id) ||
						!Number.isSafeInteger(body.start) ||
						!Number.isSafeInteger(body.end) ||
						body.start < 1 ||
						body.end < body.start ||
						body.end > 10000
					)
						return new Response(null, { status: 400 })
					const prior = counts.get(body.call_id)
					if (prior) {
						if (prior.start !== body.start || prior.end !== body.end)
							return new Response(null, { status: 409 })
						return new Response(null, { status: (await prior.exited) === 0 ? 200 : 502 })
					}
					const counter = Bun.spawn(
						[
							'bash',
							'-ec',
							`for ((n=$1;n<=$2;n++)); do
            curl -H @- --max-time 2 -fsS -X PUT --data-binary "$n" "$3" <<< "Authorization: Bearer $PROTOTYPE_TOKEN"
            printf '\\n'
            sleep 0.08
          done`,
							'count',
							String(body.start),
							String(body.end),
							endpoint + '/commit/' + body.call_id,
						],
						{
							env: { ...process.env, PROTOTYPE_TOKEN: token },
							stdout: Bun.file(join(run, body.call_id + '.numbers')),
							stderr: Bun.file(join(run, body.call_id + '.stderr')),
						},
					)
					counts.set(body.call_id, { start: body.start, end: body.end, exited: counter.exited })
					child = counter
					processes.add(counter)
					const childCode = await counter.exited
					processes.delete(counter)
					return new Response(null, { status: childCode === 0 ? 200 : 502 })
				}
				if (++calls > 6) return new Response('Model call budget exhausted', { status: 429 })
				const history: Entry[] = body.history
				if (!live) {
					const last = history.at(-1)
					if (last?.role === 'user' || (last?.role === 'tool' && last.content.status === 'interrupted'))
						return Response.json({ tool: 'read_state' })
					if (last?.role === 'tool' && last.content.status === 'completed')
						return Response.json({ tool: 'finish' })
					if (last?.role !== 'tool' || typeof last.content.last_committed !== 'number')
						return new Response('Missing state result', { status: 400 })
					return Response.json({ tool: 'count', start: last.content.last_committed + 1, end: 100 })
				}
				const model = Bun.spawn(
					[
						'claude',
						'-p',
						'--model',
						'haiku',
						'--no-session-persistence',
						'--tools',
						'',
						'--system-prompt',
						body.instructions,
						'--output-format',
						'text',
					],
					{
						cwd: run,
						stdin: new Blob([JSON.stringify(history)]),
						stdout: 'pipe',
						stderr: Bun.file(join(run, `model-${calls}.stderr`)),
					},
				)
				processes.add(model)
				const output = (await new Response(model.stdout).text()).trim()
				const modelCode = await model.exited
				processes.delete(model)
				if (modelCode !== 0) return new Response('Claude inference failed; see model stderr', { status: 502 })
				return Response.json(JSON.parse(output.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, '')))
			},
		})
	}
	let bridge = host()
	async function boot(label: string) {
		const config = await Bun.file(join(import.meta.dir, 'workerd.capnp')).text()
		await Bun.write(
			join(run, 'workerd.capnp'),
			config
				.replace('RUNNER_PORT', String(bridge.port))
				.replace('bindings = [', `bindings = [(name = "TOKEN", text = "${token}"),`),
		)
		return start(label)
	}
	let worker: Bun.Subprocess | undefined
	async function inspect() {
		const r = await fetch(endpoint + '/inspect', { headers, signal: AbortSignal.timeout(2000) })
		if (!r.ok) throw new Error('Worker inspection failed')
		return r.json() as Promise<Snapshot>
	}
	async function ready() {
		for (let i = 0; i < 100; i++) {
			try {
				return await inspect()
			} catch {
				if (worker?.exitCode != null) break
				await Bun.sleep(50)
			}
		}
		throw new Error('Worker startup failed')
	}
	const turn = (message: string) =>
		fetch(endpoint + '/turn', { method: 'POST', headers, body: message, signal: AbortSignal.timeout(120000) })
	try {
		worker = await boot('first')
		equal((await ready()).last, 0)
		let firstEnded = false
		const first = turn('Count from 1 through 100.')
			.catch(() => undefined)
			.finally(() => {
				firstEnded = true
			})
		let heartbeat = 0
		while (true) {
			const snapshot = await inspect()
			if (snapshot.last >= cut) break
			if (firstEnded) throw new Error('Turn ended before interrupt')
			if (Date.now() >= heartbeat) {
				console.log('Committed', snapshot.last)
				heartbeat = Date.now() + 5000
			}
			await Bun.sleep(30)
		}
		worker.kill('SIGKILL')
		await worker.exited
		equal(worker.signalCode, 'SIGKILL')
		await first
		ok(child)
		ok((await child.exited) !== 0)
		await bridge.stop(true)
		bridge = host()
		worker = await boot('second')
		const recovered = await ready()
		await Bun.write(join(run, 'before-resume.json'), JSON.stringify(recovered, null, 2))
		const interrupted = recovered.history.at(-1)
		ok(interrupted?.role === 'tool', 'Missing interrupted tool result')
		equal(interrupted.content.status, 'interrupted')
		const resumed = await turn('resume')
		if (!resumed.ok) throw new Error(await resumed.text())
		equal((await resumed.json()).last, 100)
		const final = await inspect()
		const tail: Entry[] = final.history.slice(recovered.history.length)
		ok(tail[0]?.role === 'user', 'Missing resume user turn')
		equal(tail[0].content, 'resume')
		const read = tail.findIndex((e) => e.role === 'assistant' && e.content.tool === 'read_state')
		ok(read > 0, 'Resumed agent must read the checkpoint')
		const result = tail[read + 1]
		ok(result?.role === 'tool', 'Missing state tool result')
		equal(result.content.last_committed, recovered.last)
		const continuation = tail.slice(read + 2).find((e) => e.role === 'assistant' && e.content.tool === 'count')
		ok(continuation?.role === 'assistant', 'Missing resumed count call')
		equal(continuation.content.start, recovered.last + 1)
		// The last committed request can lose its HTTP acknowledgement and never reach the child's stdout.
		deepStrictEqual(
			final.numbers,
			Array.from({ length: 100 }, (_, i) => i + 1),
		)
		await Bun.write(join(run, 'transcript.json'), JSON.stringify(final.history, null, 2))
		console.log(
			`Restored worker-owned transcript. Read ${recovered.last}; resumed at ${recovered.last + 1}; verified 1–100.`,
		)
	} finally {
		const active = [...processes]
		if (worker) active.push(worker)
		for (const proc of active) if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
		await Promise.all([bridge.stop(true), ...active.map((proc) => proc.exited)])
	}
}
