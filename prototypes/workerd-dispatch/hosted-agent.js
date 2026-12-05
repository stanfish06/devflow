import { DurableObject } from 'cloudflare:workers'

const instructions = `Choose the next action for this agent. You receive its ordered transcript.
Reply only with a JSON object. Tools: {"tool":"read_state"} returns the job's last committed number;
{"tool":"count","start":INTEGER,"end":INTEGER} runs a child process that prints and commits the inclusive range;
{"tool":"finish"} ends the job. Inspect state before restarting interrupted work.
Use the original user's goal to decide what to do. After a successful count use finish.`

export class Job extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env)
		this.sql = ctx.storage.sql
		this.sql.exec('CREATE TABLE IF NOT EXISTS transcript (seq INTEGER PRIMARY KEY, role TEXT, body TEXT)')
		this.sql.exec('CREATE TABLE IF NOT EXISTS numbers (n INTEGER PRIMARY KEY, call_id TEXT NOT NULL)')
		this.sql.exec('CREATE TABLE IF NOT EXISTS pending (call_id TEXT PRIMARY KEY, start_n INTEGER, end_n INTEGER)')
		if (
			!this.sql
				.exec('PRAGMA table_info(pending)')
				.toArray()
				.some((field) => field.name === 'end_n')
		) {
			this.sql.exec('ALTER TABLE pending ADD COLUMN start_n INTEGER')
			this.sql.exec('ALTER TABLE pending ADD COLUMN end_n INTEGER')
		}
		this.busy = false
		ctx.storage.transactionSync(() => {
			for (const call of this.sql.exec('SELECT * FROM pending').toArray()) {
				this.append('tool', {
					call_id: call.call_id,
					status: this.rangeComplete(call) ? 'completed' : 'interrupted',
				})
			}
			this.sql.exec('DELETE FROM pending')
		})
	}

	append(role, body) {
		this.sql.exec('INSERT INTO transcript(role,body) VALUES (?,?)', role, JSON.stringify(body))
	}

	history() {
		return this.sql
			.exec('SELECT role,body FROM transcript ORDER BY seq')
			.toArray()
			.map(({ role, body }) => ({ role, content: JSON.parse(body) }))
	}

	last() {
		return this.sql.exec('SELECT coalesce(max(n),0) AS n FROM numbers').one().n
	}

	rangeComplete({ call_id, start_n, end_n }) {
		const { total } = this.sql
			.exec(
				'SELECT count(*) AS total FROM numbers WHERE call_id=? AND n BETWEEN ? AND ?',
				call_id,
				start_n,
				end_n,
			)
			.one()
		return Number.isSafeInteger(start_n) && Number.isSafeInteger(end_n) && total === end_n - start_n + 1
	}

	async reconcile(job, call) {
		const { call_id, start_n, end_n } = call
		for (let attempt = 0; attempt < 2; attempt++) {
			let response
			try {
				response = await this.env.RUNNER.fetch('http://host/count', {
					method: 'POST',
					headers: { authorization: 'Bearer ' + this.env.TOKEN },
					body: JSON.stringify({ job, call_id, start: start_n, end: end_n }),
				})
			} catch {
				if (!this.rangeComplete(call)) continue
			}
			const status = this.rangeComplete(call) ? 'completed' : response?.ok ? 'interrupted' : 'failed'
			this.ctx.storage.transactionSync(() => {
				this.append('tool', { call_id, status })
				this.sql.exec('DELETE FROM pending WHERE call_id=?', call_id)
			})
			return true
		}
		return false
	}

	async fetch(request) {
		const url = new URL(request.url)
		if (request.headers.get('authorization') !== 'Bearer ' + this.env.TOKEN)
			return new Response(null, { status: 401 })
		const [, , job, route, call] = url.pathname.split('/')
		if (route === 'inspect' && request.method === 'GET') {
			return Response.json({
				history: this.history(),
				last: this.last(),
				numbers: this.sql
					.exec('SELECT n FROM numbers ORDER BY n')
					.toArray()
					.map((row) => row.n),
			})
		}
		if (route === 'commit' && request.method === 'PUT') {
			const n = Number(await request.text())
			if (
				!this.sql
					.exec('SELECT 1 FROM pending WHERE call_id=? AND ? BETWEEN start_n AND end_n', call, n)
					.toArray().length ||
				!Number.isSafeInteger(n) ||
				n !== this.last() + 1
			)
				return new Response(null, { status: 409 })
			this.sql.exec('INSERT INTO numbers VALUES (?,?)', n, call)
			return Response.json(n)
		}
		if (route !== 'turn' || request.method !== 'POST') return new Response(null, { status: 404 })
		const message = await request.text()
		if (this.busy) return new Response(null, { status: 409 })
		this.busy = true
		try {
			for (const call of this.sql.exec('SELECT * FROM pending').toArray()) {
				if (!(await this.reconcile(job, call)))
					return new Response('Count acknowledgement pending', { status: 503 })
			}
			this.append('user', message)
			for (let step = 0; step < 6; step++) {
				const reply = await this.env.RUNNER.fetch('http://host/model', {
					method: 'POST',
					headers: { authorization: 'Bearer ' + this.env.TOKEN },
					body: JSON.stringify({ instructions, history: this.history() }),
				})
				if (!reply.ok) throw new Error(await reply.text())
				const action = await reply.json()
				const call_id = crypto.randomUUID()
				const validRange =
					action.start === this.last() + 1 &&
					Number.isSafeInteger(action.end) &&
					action.start <= action.end &&
					action.end <= 10000
				this.ctx.storage.transactionSync(() => {
					this.append('assistant', { ...action, call_id })
					if (action.tool === 'count' && validRange)
						this.sql.exec(
							'INSERT INTO pending(call_id,start_n,end_n) VALUES (?,?,?)',
							call_id,
							action.start,
							action.end,
						)
				})
				if (action.tool === 'finish') return Response.json({ last: this.last() })
				if (action.tool === 'read_state') {
					this.append('tool', { call_id, last_committed: this.last() })
					continue
				}
				if (action.tool !== 'count') throw new Error('Unknown tool')
				if (!validRange) {
					this.append('tool', { call_id, status: 'invalid range' })
					continue
				}
				if (!(await this.reconcile(job, { call_id, start_n: action.start, end_n: action.end })))
					return new Response('Count acknowledgement pending', { status: 503 })
			}
			throw new Error('Exceeded model decision limit')
		} finally {
			this.busy = false
		}
	}
}

export default {
	fetch(request, env) {
		const match = /^\/jobs\/([\w-]+)\/(?:inspect|turn|commit\/[\w-]+)$/.exec(new URL(request.url).pathname)
		if (!match) return new Response(null, { status: 404 })
		return env.JOBS.getByName(match[1]).fetch(request)
	},
}
