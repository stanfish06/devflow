import { spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { expect, test, vi } from 'vitest'

import { executeWorkerScript } from '../src/devflow/worker-script-executor'
import { startWorkerRuntime, type ScriptStatus, type ScriptSubmission } from '../src/devflow/worker-supervisor-runtime'

async function replica(directory: string, workerId: string, jobId: string) {
	const child = spawn(
		'bun',
		[join(import.meta.dirname, 'fixtures/checkpoint-runtime.ts'), directory, workerId, jobId],
		{
			detached: true,
			stdio: ['pipe', 'pipe', 'inherit'],
		},
	)
	const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
	const closed = once(child, 'close')
	async function crash() {
		if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL')
		await closed
	}
	async function read() {
		const line = await replies.next()
		if (line.done) throw new Error('Checkpoint fixture stopped before replying')
		return JSON.parse(line.value)
	}
	try {
		expect(await read()).toEqual({ ready: true })
	} catch (error) {
		await crash()
		throw error
	}
	return {
		crash,
		async request(command: { submit?: ScriptSubmission; resume?: boolean } = {}): Promise<ScriptStatus> {
			child.stdin.write(JSON.stringify(command) + '\n')
			return read()
		},
	}
}

test('a hard kill of the supervisor and script resumes once from the undisclosed checkpoint', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'devflow-counter-recovery-'))
	const id = randomUUID(),
		jobId = randomUUID()
	const total = 100
	// Only the observer has this cutoff. The submitted program sees the target count.
	const cutoff = randomInt(15, 75)
	const source = `export default async function(job) {
		for(let n=(job.checkpoint?.n ?? 0)+1;n<=job.input.target;n++){
			await job.commit({n,receipt:crypto.randomUUID()},n)
			await new Promise(resolve=>setTimeout(resolve,15))
		}
		return job.checkpoint
	}`
	let host = await replica(dir, id, jobId)
	try {
		await host.request({ submit: { jobId, source, input: { target: total } } })
		await expect
			.poll(async () => (await host.request()).version, { interval: 20, timeout: 10000 })
			.toBeGreaterThanOrEqual(cutoff)
		await host.crash()
		host = await replica(dir, id, jobId)
		await expect.poll(async () => (await host.request()).status, { interval: 100, timeout: 5000 }).toBe('paused')
		const saved = await host.request()
		expect(saved.version).toBeGreaterThanOrEqual(cutoff)
		expect(saved.version).toBeLessThan(total)
		expect(saved.state).toMatchObject({ n: saved.version })
		await host.request({ resume: true })
		await expect
			.poll(async () => (await host.request()).status, { interval: 100, timeout: 12000 })
			.toBe('completed')
		const completed = await host.request()
		expect(completed).toMatchObject({ attempts: 2, version: total, result: { n: total } })
		const dbDir = join(dir, 'state', 'devflow-supervised-task-v1')
		const name = (await readdir(dbDir)).find((f) => f.endsWith('.sqlite'))!
		const db = new DatabaseSync(join(dbDir, name), { readOnly: true })
		try {
			const rows = db
				.prepare(
					'SELECT version, state_json, output_json FROM worker_script_checkpoints WHERE job_id=? ORDER BY version',
				)
				.all(jobId)
			expect(rows.map((row) => [row.version, JSON.parse(String(row.output_json))])).toEqual(
				Array.from({ length: total }, (_, i) => [i + 1, i + 1]),
			)
			expect(JSON.parse(String(rows[saved.version - 1]?.state_json))).toEqual(saved.state)
			expect(new Set(rows.map((row) => JSON.parse(String(row.state_json)).receipt)).size).toBe(total)
		} finally {
			db.close()
		}
	} finally {
		await host.crash()
		await rm(dir, { recursive: true, force: true })
	}
}, 25000)

test('executor records failed scripts and rejects ambient network access', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'devflow-script-isolation-'))
	const runtime = await startWorkerRuntime(
		directory,
		async () => 'inactive',
		100,
		async () => {},
	)
	const workerId = randomUUID(),
		jobId = randomUUID()
	let requests = 0
	const target = createServer((_request, response) => {
		requests++
		response.end('reachable')
	})
	await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
	const url = 'http://127.0.0.1:' + (target.address() as AddressInfo).port
	try {
		const source = `export default async function(job) {
			try { await fetch(job.input.url); } catch { await job.commit({offline:true}) }
			throw new Error('calculation failed')
		}`
		await runtime.submitScript(workerId, { jobId, source, input: { url } })
		const claim = await runtime.claimScript(workerId)
		if (!claim) throw new Error('Expected a runnable job')
		await executeWorkerScript(runtime, workerId, claim, AbortSignal.timeout(10000))
		expect(await runtime.readScript(workerId, jobId)).toMatchObject({
			status: 'failed',
			error: 'calculation failed',
			state: { offline: true },
		})
		expect(requests).toBe(0)
	} finally {
		target.close()
		await runtime.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15000)

test.each(['startup signal', 'startup failure', 'response signal', 'malformed response', 'compiler error'] as const)(
	'preserves lease recovery for interruptions and records invalid scripts (%s)',
	async (scenario) => {
		const dir = await mkdtemp(join(tmpdir(), 'devflow-attempt-recovery-'))
		const runtime = await startWorkerRuntime(
			dir,
			async () => 'inactive',
			50,
			async () => {},
			600,
		)
		const workerId = randomUUID()
		const jobId = randomUUID()
		try {
			let binary: string | undefined
			if (scenario !== 'compiler error') {
				// Emulate workerd's control socket to interrupt it at a deterministic point in its protocol.
				binary = join(dir, 'fixture-runtime')
				const fixture =
					scenario === 'startup signal'
						? "process.kill(process.pid, 'SIGKILL')"
						: `
					const server = require('node:http').createServer((_req, res) => {
						${
							scenario === 'response signal'
								? `
							res.write('{"result":')
							setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100)
						`
								: "res.end('invalid JSON')"
						}
					})
					server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({
						event: 'listen', socket: 'http', port: server.address().port
					})))
				`
				await writeFile(
					binary,
					'#!/usr/bin/env node\n' + (scenario === 'startup failure' ? 'process.exit(74)' : fixture),
					{ mode: 0o700 },
				)
			}
			const source = scenario === 'compiler error' ? 'export default ! !' : 'export default () => null'
			await runtime.submitScript(workerId, { jobId, source, input: null })
			const claim = await runtime.claimScript(workerId)
			if (!claim) throw new Error('Expected a runnable job')
			await executeWorkerScript(runtime, workerId, claim, AbortSignal.timeout(10000), 75, 5000, undefined, binary)
			if (scenario === 'startup signal' || scenario === 'startup failure' || scenario === 'response signal') {
				await expect.poll(async () => (await runtime.readScript(workerId, jobId))?.status).toBe('paused')
			} else {
				expect(await runtime.readScript(workerId, jobId)).toMatchObject({
					status: 'failed',
					error:
						scenario === 'compiler error'
							? expect.stringContaining('SyntaxError')
							: 'Script returned an invalid or oversized JSON result',
				})
			}
		} finally {
			await runtime.stop()
			await rm(dir, { recursive: true, force: true })
		}
	},
)

test('closing the API pipe kills an attempt blocked in synchronous user code', async () => {
	const fixture = `
		process.on('SIGTERM', () => {})
		const deadline = Date.now() + 3000
		require('node:fs').writeSync(1, 'running\\n')
		while (Date.now() < deadline) {}
	`
	const host = fileURLToPath(new URL('../src/devflow/worker-supervisor-host.mjs', import.meta.url))
	const child = spawn(process.execPath, [host, process.execPath, '-e', fixture], {
		env: { DEVFLOW_SCRIPT_ATTEMPT: '1' },
		stdio: ['pipe', 'pipe', 'inherit'],
	})
	const closed = once(child, 'close')
	try {
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
		expect((await lines.next()).value).toBe('running')
	} finally {
		child.stdin.end()
		expect(await closed).toEqual([null, 'SIGKILL'])
	}
})

test.skipIf(process.platform !== 'linux')(
	'the Linux attempt refuses an ArrayBuffer over its process memory budget',
	async () => {
		const dir = await mkdtemp(join(tmpdir(), 'devflow-script-memory-'))
		const runtime = await startWorkerRuntime(dir, async () => 'inactive')
		const workerId = randomUUID(),
			jobId = randomUUID()
		try {
			await runtime.submitScript(workerId, {
				jobId,
				input: null,
				source: 'export default () => { try { return new ArrayBuffer(2 ** 31).byteLength } catch(e) { return e.name } }',
			})
			const claim = await runtime.claimScript(workerId)
			if (!claim) throw new Error('Missing claim')
			await executeWorkerScript(runtime, workerId, claim, AbortSignal.timeout(10000))
			expect(await runtime.readScript(workerId, jobId)).toMatchObject({
				status: 'completed',
				result: 'RangeError',
			})
		} finally {
			await runtime.stop()
			await rm(dir, { recursive: true, force: true })
		}
	},
)

test.skipIf(process.platform !== 'linux')('the script host preserves a stricter inherited data limit', async () => {
	const host = fileURLToPath(new URL('../src/devflow/worker-supervisor-host.mjs', import.meta.url))
	const child = spawn(
		'/bin/sh',
		['-c', 'ulimit -d 917504 && exec "$@"', 'worker-test', process.execPath, host, '/bin/sh', '-c', 'ulimit -d'],
		{
			env: { DEVFLOW_SCRIPT_ATTEMPT: '1' },
			stdio: ['pipe', 'pipe', 'inherit'],
		},
	)
	const closed = once(child, 'close')
	let output = ''
	child.stdout.setEncoding('utf8').on('data', (chunk) => {
		output += chunk
	})
	expect(await closed).toEqual([0, null])
	expect(output.trim()).toBe('917504')
})

test.each([1, 2])('recovers a committed checkpoint when %i acknowledgements are lost', async (lost) => {
	const dir = await mkdtemp(join(tmpdir(), 'devflow-checkpoint-ack-'))
	const runtime = await startWorkerRuntime(
		dir,
		async () => 'inactive',
		50,
		async () => {},
		600,
	)
	const workerId = randomUUID(),
		jobId = randomUUID()
	const bodies: unknown[] = []
	const nativeFetch = globalThis.fetch
	const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const response = await nativeFetch(input, init)
		if (String(input).endsWith('/script-checkpoint')) {
			bodies.push(init?.body)
			if (bodies.length <= lost) {
				await response.body?.cancel()
				throw new TypeError('Acknowledgement lost after commit')
			}
		}
		return response
	})
	try {
		await runtime.submitScript(workerId, {
			jobId,
			source: 'export default async (job) => { await job.commit({n:1}, 42); return 1 }',
			input: null,
		})
		const claim = await runtime.claimScript(workerId)
		if (!claim) throw new Error('Missing claim')
		await executeWorkerScript(runtime, workerId, claim, AbortSignal.timeout(9000), 75)
		expect(bodies).toHaveLength(2)
		expect(bodies[0]).toBe(bodies[1])
		await expect
			.poll(async () => (await runtime.readScript(workerId, jobId))?.status)
			.toBe(lost === 1 ? 'completed' : 'paused')
		expect(await runtime.scriptCheckpoints(workerId, jobId)).toEqual([{ version: 1, state: { n: 1 }, output: 42 }])
	} finally {
		network.mockRestore()
		await runtime.stop()
		await rm(dir, { recursive: true, force: true })
	}
})

test('idle expiry while a checkpoint acknowledgement is pending keeps the SQLite result resumable', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'devflow-checkpoint-idle-'))
	const runtime = await startWorkerRuntime(
		dir,
		async () => 'inactive',
		50,
		async () => {},
		500,
	)
	const workerId = randomUUID(),
		jobId = randomUUID()
	const committed = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const checkpoint = runtime.checkpointScript
	const acknowledgement = vi.spyOn(runtime, 'checkpointScript').mockImplementation(async (...args) => {
		await checkpoint(...args)
		committed.resolve()
		await release.promise
	})
	try {
		await runtime.submitScript(workerId, {
			jobId,
			input: null,
			source: 'export default async job => {await job.commit(1,"saved"); return 2}',
		})
		const claim = await runtime.claimScript(workerId)
		if (!claim) throw new Error('Expected runnable job')
		const attempt = executeWorkerScript(runtime, workerId, claim, AbortSignal.timeout(8000), 50, 800)
		await committed.promise
		await attempt
		release.resolve()
		await expect.poll(async () => (await runtime.readScript(workerId, jobId))?.status).toBe('paused')
		expect(await runtime.scriptCheckpoints(workerId, jobId)).toEqual([{ version: 1, state: 1, output: 'saved' }])
	} finally {
		release.resolve()
		acknowledgement.mockRestore()
		await runtime.stop()
		await rm(dir, { recursive: true, force: true })
	}
})
