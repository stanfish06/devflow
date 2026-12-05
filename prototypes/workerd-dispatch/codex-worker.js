import { DurableObject } from 'cloudflare:workers'

export class Job extends DurableObject {
	async fetch(request) {
		const storage = this.ctx.storage
		const sql = storage.sql
		sql.exec('CREATE TABLE IF NOT EXISTS numbers(n INTEGER PRIMARY KEY)')
		sql.exec('CREATE TABLE IF NOT EXISTS reads(last_committed INTEGER)')
		const last = sql.exec('SELECT coalesce(max(n),0) AS n FROM numbers').one().n
		const path = new URL(request.url).pathname
		if (request.method === 'GET') {
			if (path.endsWith('/state')) {
				sql.exec('INSERT INTO reads VALUES (?)', last)
				return Response.json({ last_committed: last })
			}
			const thread = await storage.get('thread')
			let transcript = await storage.get('transcript')
			if (thread && !transcript && this.env.AGENT === 'claude-sdk') {
				const response = await this.env.RUNNER.fetch('http://localhost/transcripts/' + thread)
				if (response.ok) {
					transcript = (await response.json()).transcript
					await storage.put('transcript', transcript)
				} else if (response.status !== 404) throw new Error('Transcript lookup failed: ' + response.status)
			}
			return Response.json({
				last,
				thread,
				transcript,
				reads: sql.exec('SELECT * FROM reads').toArray(),
			})
		}
		if (request.method === 'PUT') {
			const n = Number(await request.text())
			if (!Number.isSafeInteger(n) || n !== last + 1) return new Response(null, { status: 409 })
			sql.exec('INSERT INTO numbers VALUES (?)', n)
			return Response.json(n)
		}
		if (this.running) return new Response('Turn active', { status: 409 })
		this.running = true
		let ws
		try {
			const { message } = await request.json()
			if (this.env.AGENT === 'claude-sdk') {
				const prior = await storage.get('thread')
				const session = prior ?? crypto.randomUUID()
				await storage.put('thread', session)
				const response = await this.env.RUNNER.fetch('http://localhost/turn', {
					method: 'POST',
					body: JSON.stringify({ session, message, resume: Boolean(prior) }),
				})
				if (!response.ok) throw new Error(await response.text())
				const result = await response.json()
				if (result.thread !== session) throw new Error('SDK session changed')
				return Response.json(result)
			}
			const conn = await this.env.RUNNER.fetch('http://localhost/', { headers: { Upgrade: 'websocket' } })
			ws = conn.webSocket
			if (!ws) throw new Error('Codex WebSocket handshake failed: ' + conn.status + ' ' + (await conn.text()))
			ws.accept()
			const waiting = new Map()
			let seq = 0
			const finished = Promise.withResolvers()
			finished.promise.catch(() => {})
			const closed = () => {
				const error = new Error('Codex disconnected')
				for (const task of waiting.values()) task.reject(error)
				finished.reject(error)
			}
			ws.addEventListener('close', closed)
			ws.addEventListener('error', closed)
			ws.addEventListener('message', (event) => {
				const msg = JSON.parse(event.data)
				const task = waiting.get(msg.id)
				if (task) {
					waiting.delete(msg.id)
					if (msg.error) task.reject(new Error(JSON.stringify(msg.error)))
					else task.resolve(msg.result)
				} else if (msg.method === 'turn/completed') {
					finished.resolve(msg.params.turn)
				} else if (msg.id !== undefined && msg.method) {
					ws.send(
						JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Unsupported client request' } }),
					)
				}
			})
			function rpc(method, params) {
				const id = ++seq
				const task = Promise.withResolvers()
				waiting.set(id, task)
				ws.send(JSON.stringify({ id, method, params }))
				return task.promise
			}
			await rpc('initialize', {
				clientInfo: { name: 'devflow', version: '1' },
				capabilities: { experimentalApi: true },
			})
			ws.send(JSON.stringify({ method: 'initialized' }))
			const prior = await storage.get('thread')
			const settings = { approvalPolicy: 'never', sandbox: 'workspace-write' }
			const { thread } = prior
				? await rpc('thread/resume', { threadId: prior, ...settings })
				: await rpc('thread/start', settings)
			if (prior && thread.id !== prior) throw new Error('Codex returned a different thread')
			await storage.put({ thread: thread.id, transcript: thread.path })
			await rpc('turn/start', {
				threadId: thread.id,
				input: [{ type: 'text', text: message, text_elements: [] }],
			})
			const turn = await finished.promise
			if (turn.status !== 'completed') throw new Error(JSON.stringify(turn.error ?? turn.status))
			return Response.json({ thread: thread.id, turn: turn.id })
		} catch (error) {
			return new Response(String(error), { status: 502 })
		} finally {
			ws?.close()
			this.running = false
		}
	}
}
export default {
	fetch(request, env) {
		const [, jobs, id] = new URL(request.url).pathname.split('/')
		if (jobs !== 'jobs' || !id) return new Response(null, { status: 404 })
		return env.JOBS.getByName(id).fetch(request)
	},
}
