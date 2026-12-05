import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { join } from 'node:path'

type Entry = { role: string; content: any }
type Options = { run: string; port: string; live: boolean; start: (label: string) => Bun.Subprocess }

export async function verifyHosted({ run, port, live, start }: Options) {
	const job = crypto.randomUUID()
	const endpoint = `http://127.0.0.1:${port}/jobs/${job}`
	const cut = randomInt(30, 71)
	let calls = 0
	let child: Bun.Subprocess | undefined
	function host() {
		return Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			idleTimeout: 120,
			async fetch(request) {
				const body = await request.json()
				if (new URL(request.url).pathname === '/count') {
					if (body.job !== job) return new Response(null, { status: 404 })
					child = Bun.spawn(
						[
							'bash',
							'-ec',
							`for ((n=$1;n<=$2;n++)); do
            curl --max-time 2 -fsS -X PUT --data-binary "$n" "$3"
            printf '\\n'
            sleep 0.08
          done`,
							'count',
							String(body.start),
							String(body.end),
							endpoint + '/commit/' + body.call_id,
						],
						{
							stdout: Bun.file(join(run, body.call_id + '.numbers')),
							stderr: Bun.file(join(run, body.call_id + '.stderr')),
						},
					)
					return new Response(null, { status: (await child.exited) === 0 ? 200 : 502 })
				}
				if (++calls > 6) return new Response('Model call budget exhausted', { status: 429 })
				const history: Entry[] = body.history
				if (!live) {
					const last = history.at(-1)
					if (last?.role === 'user') return Response.json({ tool: 'read_state' })
					if (last?.content.status === 'completed') return Response.json({ tool: 'finish' })
					return Response.json({ tool: 'count', start: last?.content.last_committed + 1, end: 100 })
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
				const output = (await new Response(model.stdout).text()).trim()
				if ((await model.exited) !== 0)
					return new Response('Claude inference failed; see model stderr', { status: 502 })
				return Response.json(JSON.parse(output.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, '')))
			},
		})
	}
	let bridge = host()
	async function boot(label: string) {
		const config = await Bun.file(join(import.meta.dir, 'workerd.capnp')).text()
		await Bun.write(join(run, 'workerd.capnp'), config.replace('RUNNER_PORT', String(bridge.port)))
		return start(label)
	}
	let worker = await boot('first')
	async function inspect() {
		const r = await fetch(endpoint + '/inspect', { signal: AbortSignal.timeout(2000) })
		if (!r.ok) throw new Error('Worker inspection failed')
		return r.json()
	}
	async function ready() {
		for (let i = 0; i < 100; i++) {
			try {
				return await inspect()
			} catch {
				if (worker.exitCode !== null) break
				await Bun.sleep(50)
			}
		}
		throw new Error('Worker startup failed')
	}
	const turn = (message: string) =>
		fetch(endpoint + '/turn', { method: 'POST', body: message, signal: AbortSignal.timeout(120000) })
	try {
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
		equal(recovered.history.at(-1).content.status, 'interrupted')
		const resumed = await turn('resume')
		if (!resumed.ok) throw new Error(await resumed.text())
		equal((await resumed.json()).last, 100)
		const final = await inspect()
		const tail: Entry[] = final.history.slice(recovered.history.length)
		equal(tail[0].content, 'resume')
		const read = tail.findIndex((e) => e.role === 'assistant' && e.content.tool === 'read_state')
		ok(read > 0)
		equal(tail[read + 1].content.last_committed, recovered.last)
		const continuation = tail.slice(read + 2).find((e) => e.content.tool === 'count')
		equal(continuation?.content.start, recovered.last + 1)
		const outputs = await Promise.all(
			final.history
				.filter((e: Entry) => e.content.tool === 'count')
				.map(async (e: Entry) =>
					(await Bun.file(join(run, e.content.call_id + '.numbers')).text()).trim().split(/\s+/).map(Number),
				),
		)
		deepStrictEqual(
			outputs.flat(),
			Array.from({ length: 100 }, (_, i) => i + 1),
		)
		await Bun.write(join(run, 'transcript.json'), JSON.stringify(final.history, null, 2))
		console.log(
			`Restored worker-owned transcript. Read ${recovered.last}; resumed at ${recovered.last + 1}; verified 1–100.`,
		)
	} finally {
		if (worker.exitCode === null && worker.signalCode === null) worker.kill()
		await worker.exited
		await bridge.stop(true)
	}
}
