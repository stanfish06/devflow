import { Database } from 'bun:sqlite'
import { expect, mock, test } from 'bun:test'

mock.module('cloudflare:workers', () => ({
	DurableObject: class {
		constructor(
			public ctx: unknown,
			public env: unknown,
		) {}
	},
}))

const { Job: Hosted } = await import('./hosted-agent.js')
const { Job: Native, default: nativeCounter } = await import('./codex-worker.js')
const { Job: Dispatch } = await import('./worker.js')
const { default: agentCounter } = await import('./agent-counter.js')

function storage() {
	const db = new Database(':memory:')
	const kv = new Map<string, unknown>()
	const store = {
		sql: {
			exec: (query: string, ...params: (string | number)[]) => {
				const rows = db.query(query).all(...params)
				return { toArray: () => rows, one: () => rows[0] }
			},
		},
		transactionSync: (f: () => unknown) => db.transaction(f)(),
		get: (key: string) => kv.get(key),
		put: (key: string | Record<string, unknown>, value: unknown) => {
			if (typeof key === 'string') kv.set(key, value)
			else for (const [k, v] of Object.entries(key)) kv.set(k, v)
		},
	}
	return { store, db }
}

const request = (path: string, method = 'GET', body?: string, headers?: Record<string, string>) =>
	new Request('http://worker/jobs/test/' + path, { method, body, headers })

test('a dropped host response keeps its call active and reconciles it without recounting', async () => {
	const { store, db } = storage()
	let call = ''
	let acknowledged = false
	const attempted: string[] = []
	const env = {
		TOKEN: 'test-control',
		RUNNER: {
			fetch: async (url: string, init: RequestInit) => {
				if (url.endsWith('/count')) {
					call = JSON.parse(String(init.body)).call_id
					attempted.push(call)
					if (acknowledged) return new Response()
					throw new Error('bridge disconnected')
				}
				return Response.json(call ? { tool: 'finish' } : { tool: 'count', start: 1, end: 5 })
			},
		},
	}
	const headers = { authorization: 'Bearer test-control' }
	try {
		const job = new Hosted({ storage: store }, env)
		expect((await job.fetch(request('turn', 'POST', 'count', headers))).status).toBe(503)
		for (let i = 1; i <= 5; i++)
			expect((await job.fetch(request('commit/' + call, 'PUT', String(i), headers))).status).toBe(200)
		acknowledged = true
		expect((await job.fetch(request('turn', 'POST', 'resume', headers))).status).toBe(200)
		expect(attempted).toEqual([call, call, call])
		const snapshot = await (await job.fetch(request('inspect', 'GET', undefined, headers))).json()
		expect(snapshot.history).toContainEqual({ role: 'tool', content: { call_id: call, status: 'completed' } })
		expect((await job.fetch(request('commit/' + call, 'PUT', '1', headers))).status).toBe(409)
		expect(snapshot.numbers).toEqual([1, 2, 3, 4, 5])
	} finally {
		db.close()
	}
})

test('malformed SDK routes cannot run a turn, and a failed first attempt checks native disk on retry', async () => {
	const { store, db } = storage()
	const session = crypto.randomUUID()
	const turns: boolean[] = []
	const env = {
		TOKEN: 'private',
		SDK_SESSION: session,
		AGENT: 'claude-sdk',
		RUNNER: {
			fetch: async (url: string, init: RequestInit) => {
				if (url.includes('/transcripts/')) return new Response(null, { status: 404 })
				turns.push(JSON.parse(String(init.body)).resume)
				return new Response('SDK disconnected before transcript creation', { status: 502 })
			},
		},
	}
	try {
		const job = Object.assign(new Native(), { ctx: { storage: store }, env })
		const headers = { authorization: 'Bearer private' }
		const body = JSON.stringify({ message: 'assign', lease: 'first', turnId: crypto.randomUUID() })
		expect((await job.fetch(request('inspect', 'POST', body, headers))).status).toBe(404)
		expect((await job.fetch(request('turn', 'POST', body))).status).toBe(401)
		expect((await job.fetch(request('turn', 'POST', body, headers))).status).toBe(502)
		expect(
			(
				await Object.assign(new Native(), { ctx: { storage: store }, env }).fetch(
					request('turn', 'POST', body, headers),
				)
			).status,
		).toBe(502)
		expect(turns).toEqual([false, false])
		expect((await job.fetch(request('commit', 'PUT', '1', { 'x-step-lease': 'first' }))).status).toBe(409)
	} finally {
		db.close()
	}
})

test('state reads require the active turn, and inspecting a candidate file does not confirm the thread', async () => {
	const { store, db } = storage()
	const session = crypto.randomUUID()
	const turnId = crypto.randomUUID()
	const started = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<Response>()
	const env = {
		TOKEN: 'private',
		SDK_SESSION: session,
		AGENT: 'claude-sdk',
		JOB: 'test',
		RUNNER: {
			fetch: async (url: string, init: RequestInit) => {
				expect(new Headers(init.headers).get('x-job-id')).toBe('test')
				if (url.includes('/transcripts/')) return Response.json({ transcript: 'candidate.jsonl' })
				started.resolve()
				return finish.promise
			},
		},
	}
	const headers = { authorization: 'Bearer private' }
	const getByName = mock(() => {
		throw new Error('unexpected foreign job')
	})
	expect(
		(await nativeCounter.fetch(new Request('http://worker/jobs/foreign/turn'), { ...env, JOBS: { getByName } }))
			.status,
	).toBe(404)
	expect(getByName).not.toHaveBeenCalled()
	try {
		const job = Object.assign(new Native(), { ctx: { storage: store }, env })
		const turn = job.fetch(
			request('turn', 'POST', JSON.stringify({ message: 'resume', lease: 'current', turnId }), headers),
		)
		await started.promise
		expect((await job.fetch(request('state'))).status).toBe(409)
		expect((await job.fetch(request('state', 'GET', undefined, { 'x-step-lease': 'expired' }))).status).toBe(409)
		expect((await job.fetch(request('state', 'GET', undefined, { 'x-step-lease': 'current' }))).status).toBe(200)
		const snapshot = await (await job.fetch(request('inspect', 'GET', undefined, headers))).json()
		expect(snapshot).toMatchObject({
			candidate: session,
			transcript: 'candidate.jsonl',
			reads: [{ last_committed: 0, turn_id: turnId }],
		})
		expect(store.get('thread')).toBeUndefined()
		finish.resolve(Response.json({ thread: session }))
		expect((await turn).status).toBe(200)
		expect(store.get('thread')).toBe(session)
	} finally {
		db.close()
	}
})

test('transient and malformed dispatch replies retain the previous job and alarm', async () => {
	const queued = { id: 'job', stage: 'running' }
	const ctx = { storage: { get: () => queued, setAlarm: mock(() => {}), transaction: mock(() => {}) } }
	const responses = [
		new Response('{"stage":"completed","report":"wrong"}', { status: 503 }),
		new Response('broken'),
		Response.json({ id: 'other', stage: 'completed', report: 'wrong' }),
		Response.json({ stage: 'completed' }),
	]
	const job = Object.assign(new Dispatch(), { ctx, env: { RUNNER: { fetch: () => responses.shift() } } })
	for (let i = 0; i < 4; i++) await job.alarm()
	expect(ctx.storage.setAlarm).toHaveBeenCalledTimes(4)
	expect(ctx.storage.transaction).not.toHaveBeenCalled()
})

test('counter dispatch requires both a job ID and an action', async () => {
	const getByName = mock(() => ({ fetch: () => Response.json(1) }))
	expect(
		(await agentCounter.fetch(new Request('http://worker/jobs/1', { method: 'PUT' }), { JOBS: { getByName } }))
			.status,
	).toBe(404)
	expect(getByName).not.toHaveBeenCalled()
})

test('Claude evidence crosses a torn record and metadata and stops at the next genuine user turn', async () => {
	const rows = [
		'{"type":"discarded-at-crash-',
		JSON.stringify({ type: 'user', message: { content: 'resume' } }),
		JSON.stringify({
			type: 'assistant',
			message: {
				content: [{ type: 'tool_use', name: 'Bash', id: 'read', input: { command: 'read saved state' } }],
			},
		}),
		JSON.stringify({ type: 'user', isMeta: true, message: { content: 'metadata' } }),
		JSON.stringify({
			type: 'user',
			message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: '{"last_committed":47}' }] },
		}),
		JSON.stringify({ type: 'user', message: { content: 'another task' } }),
		JSON.stringify({
			type: 'assistant',
			message: {
				content: [{ type: 'tool_use', name: 'Bash', id: 'later', input: { command: 'unrelated call' } }],
			},
		}),
	]
	const proc = Bun.spawn([import.meta.dir + '/show-resume-evidence.sh', '/dev/stdin'], {
		stdin: new Blob([rows.join('\n')]),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	expect(await proc.exited).toBe(0)
	const output = await new Response(proc.stdout).text()
	expect(output).toContain('{"last_committed":47}')
	expect(output).not.toContain('unrelated call')
	const { transcriptRecords } = await import('./transcript-records')
	expect(() => [...transcriptRecords('{bad}\n{"valid":true}')]).toThrow('line 1')
})
