import { DurableObject } from 'cloudflare:workers'

export class Job extends DurableObject {
	async fetch(request) {
		const storage = this.ctx.storage
		const sql = storage.sql
		sql.exec('CREATE TABLE IF NOT EXISTS numbers(n INTEGER PRIMARY KEY)')
		sql.exec('CREATE TABLE IF NOT EXISTS reads(last_committed INTEGER, turn_id TEXT)')
		if (
			!sql
				.exec('PRAGMA table_info(reads)')
				.toArray()
				.some((col) => col.name === 'turn_id')
		)
			sql.exec('ALTER TABLE reads ADD COLUMN turn_id TEXT')
		const last = () => sql.exec('SELECT coalesce(max(n),0) AS n FROM numbers').one().n
		const path = new URL(request.url).pathname
		const route = path.split('/').at(-1)
		const headers = { authorization: 'Bearer ' + this.env.TOKEN, 'x-job-id': this.env.JOB }
		if ((route === 'inspect' || route === 'turn') && request.headers.get('authorization') !== headers.authorization)
			return new Response(null, { status: 401 })
		if (request.method === 'GET' && (route === 'state' || route === 'inspect')) {
			if (path.endsWith('/state')) {
				if (!this.lease || request.headers.get('x-step-lease') !== this.lease)
					return new Response(null, { status: 409 })
				sql.exec('INSERT INTO reads(last_committed,turn_id) VALUES (?,?)', last(), this.turnId)
				return Response.json({ last_committed: last() })
			}
			const thread = await storage.get('thread')
			const candidate = thread ?? (await storage.get('candidate'))
			let transcript = await storage.get('transcript')
			if (candidate && !transcript && this.env.AGENT === 'claude-sdk') {
				const response = await this.env.RUNNER.fetch('http://localhost/transcripts/' + candidate, {
					headers,
					signal: AbortSignal.timeout(3000),
				})
				if (response.ok) {
					transcript = (await response.json()).transcript
				} else if (response.status !== 404) throw new Error('Transcript lookup failed: ' + response.status)
			}
			return Response.json({
				last: last(),
				thread,
				candidate,
				transcript,
				reads: sql.exec('SELECT * FROM reads').toArray(),
			})
		}
		if (request.method === 'PUT' && route === 'commit') {
			const n = Number(await request.text())
			if (
				!this.lease ||
				request.headers.get('x-step-lease') !== this.lease ||
				!Number.isSafeInteger(n) ||
				n !== last() + 1 ||
				n > 100
			)
				return new Response(null, { status: 409 })
			sql.exec('INSERT INTO numbers VALUES (?)', n)
			return Response.json(n)
		}
		if (request.method !== 'POST' || route !== 'turn') return new Response(null, { status: 404 })
		if (this.running) return new Response('Turn active', { status: 409 })
		this.running = true
		let ws
		let removeDeadline
		try {
			const body = await request.json().catch(() => null)
			if (
				!body ||
				typeof body.message !== 'string' ||
				typeof body.lease !== 'string' ||
				!body.lease ||
				!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.turnId)
			)
				return new Response(null, { status: 400 })
			const { message } = body
			this.lease = body.lease
			this.turnId = body.turnId
			if (this.env.AGENT === 'claude-sdk') {
				const prior = await storage.get('thread')
				const session = prior ?? this.env.SDK_SESSION
				await storage.put('candidate', session)
				const lookup = await this.env.RUNNER.fetch('http://localhost/transcripts/' + session, {
					headers,
					signal: AbortSignal.timeout(3000),
				})
				if (!lookup.ok && lookup.status !== 404)
					throw new Error('SDK transcript lookup failed: ' + lookup.status)
				if (prior && !lookup.ok) throw new Error('The previously confirmed SDK transcript is missing')
				const response = await this.env.RUNNER.fetch('http://localhost/turn', {
					method: 'POST',
					headers,
					signal: AbortSignal.timeout(85000),
					body: JSON.stringify({ session, message, resume: lookup.ok, turnId: this.turnId }),
				})
				if (!response.ok) throw new Error(await response.text())
				const result = await response.json()
				if (result.thread !== session) throw new Error('SDK session changed')
				await storage.put('thread', session)
				return Response.json(result)
			}
			const deadline = AbortSignal.timeout(85000)
			const conn = await this.env.RUNNER.fetch('http://localhost/', {
				signal: deadline,
				headers: { Upgrade: 'websocket' },
			})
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
			deadline.throwIfAborted()
			deadline.addEventListener('abort', closed, { once: true })
			removeDeadline = () => deadline.removeEventListener('abort', closed)
			ws.addEventListener('close', closed)
			ws.addEventListener('error', closed)
			ws.addEventListener('message', (event) => {
				const msg = JSON.parse(event.data)
				const task = msg.method === undefined ? waiting.get(msg.id) : undefined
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
			const settings = {
				approvalPolicy: 'never',
				sandbox: 'workspace-write',
				config: { 'shell_environment_policy.set': { DEVFLOW_COUNTER_LEASE_FILE: 'lease-' + this.turnId } },
			}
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
			removeDeadline?.()
			ws?.close()
			this.lease = null
			this.running = false
		}
	}
}
export default {
	fetch(request, env) {
		const match = /^\/jobs\/([\w-]+)\/(inspect|state|commit|turn)$/.exec(new URL(request.url).pathname)
		if (!match || match[1] !== env.JOB) return new Response(null, { status: 404 })
		return env.JOBS.getByName(match[1]).fetch(request)
	},
}
