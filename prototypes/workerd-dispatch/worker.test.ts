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
const { Job: Native } = await import('./codex-worker.js')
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

test('a dropped bridge response closes the pending call while the same object stays live', async () => {
	const { store, db } = storage()
	let call: string | undefined
	const env = {
		TOKEN: 'test-control',
		RUNNER: {
			fetch: async (url: string, init: RequestInit) => {
				if (url.endsWith('/count')) {
					call = JSON.parse(String(init.body)).call_id
					throw new Error('bridge disconnected')
				}
				return Response.json(call ? { tool: 'finish' } : { tool: 'count', start: 1, end: 5 })
			},
		},
	}
	const headers = { authorization: 'Bearer test-control' }
	try {
		const job = new Hosted({ storage: store }, env)
		expect((await job.fetch(request('turn', 'POST', 'count', headers))).status).toBe(200)
		const snapshot = await (await job.fetch(request('inspect', 'GET', undefined, headers))).json()
		expect(snapshot.history).toContainEqual({ role: 'tool', content: { call_id: call, status: 'interrupted' } })
		expect((await job.fetch(request('commit/' + call, 'PUT', '1', headers))).status).toBe(409)
		expect(snapshot.numbers).toEqual([])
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
		const body = JSON.stringify({ message: 'assign', lease: 'first' })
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
