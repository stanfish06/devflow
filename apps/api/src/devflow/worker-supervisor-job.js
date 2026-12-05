import { DurableObject } from 'cloudflare:workers'

import { WorkerScripts, scriptActions } from './scripts.js'

const identityFields = ['eventId', 'sessionId', 'eventType', 'role', 'toolCallId', 'toolResultForId']

// Keep both ends of output so a recovery turn sees the command's final diagnostic or exit status.
function recoveryExcerpt(event, payload, maxChars) {
	if (payload.length <= maxChars) return payload
	const fields = Object.entries(event).map(([key, value]) => ({
		key,
		value,
		text: typeof value === 'string' ? value : JSON.stringify(value),
	}))
	function encode(retain) {
		const excerpt = { journalExcerptClipped: true }
		for (const { key, value, text } of fields) {
			if (identityFields.includes(key) || text.length <= retain) excerpt[key] = value
			else {
				const side = Math.floor(retain / 2)
				excerpt[key] = text.slice(0, side) + ' [… omitted …] ' + text.slice(text.length - side)
			}
		}
		return JSON.stringify(excerpt)
	}
	let low = 0
	let high = maxChars
	while (low < high) {
		const mid = Math.ceil((low + high) / 2)
		if (encode(mid).length <= maxChars) low = mid
		else high = mid - 1
	}
	return encode(low)
}

const recoveryColumns = 'seq, COALESCE(recovery_payload, payload) AS context'
const journalActions = {
	...Object.fromEntries(scriptActions.map((action) => ['script-' + action, ['POST']])),
	'': ['PUT'],
	journal: ['PUT', 'GET'],
	'journal-tail': ['GET'],
	'journal-missing': ['POST'],
}

export class Job extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env)
		this.sql = ctx.storage.sql
		this.scripts = new WorkerScripts(ctx.storage, Number(env.LEASE_MS))
		this.sql.exec('CREATE TABLE IF NOT EXISTS worker_identity (task_id TEXT PRIMARY KEY)')
		this.sql.exec(`CREATE TABLE IF NOT EXISTS worker_journal (
			seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
			event_type TEXT NOT NULL, role TEXT NOT NULL, tool_call_id TEXT,
			tool_result_for_id TEXT, recovery_payload TEXT, payload TEXT NOT NULL)`)
		this.sql.exec(
			'CREATE INDEX IF NOT EXISTS worker_journal_result_idx ON worker_journal(seq) WHERE tool_result_for_id IS NOT NULL',
		)
		this.sql.exec(
			'CREATE INDEX IF NOT EXISTS worker_journal_call_idx ON worker_journal(session_id, tool_call_id, seq) WHERE tool_call_id IS NOT NULL',
		)
		this.sql.exec(
			"CREATE INDEX IF NOT EXISTS worker_journal_instruction_idx ON worker_journal(seq) WHERE role='user' AND event_type='message'",
		)
		this.sql.exec(`CREATE TABLE IF NOT EXISTS worker_journal_chunks (
			seq INTEGER NOT NULL REFERENCES worker_journal(seq), part INTEGER NOT NULL,
			payload TEXT NOT NULL, PRIMARY KEY (seq, part))`)
		// A local SQLite client can inspect full events, including results split across rows.
		this.sql.exec(`CREATE VIEW IF NOT EXISTS worker_transcript AS
			SELECT seq, event_id, session_id, event_type, role, tool_call_id, tool_result_for_id,
				j.payload || COALESCE((SELECT group_concat(part_payload, '') FROM
					(SELECT c.payload AS part_payload FROM worker_journal_chunks c WHERE c.seq = j.seq ORDER BY part)), '') AS payload
			FROM worker_journal j`)
	}

	payload(row) {
		const parts = this.sql.exec('SELECT payload FROM worker_journal_chunks WHERE seq = ? ORDER BY part', row.seq)
		return [row.payload, ...Array.from(parts, (part) => part.payload)].join('')
	}

	appendJournal(event, onlyIfMissing) {
		if (
			!event ||
			!['eventId', 'sessionId', 'eventType', 'role'].every((key) => typeof event[key] === 'string' && event[key])
		) {
			return new Response(null, { status: 400 })
		}
		// JSONB and runners can reorder object keys when they replay the same event.
		const payload = JSON.stringify(event, (_, value) => {
			if (!value || typeof value !== 'object' || Array.isArray(value)) return value
			return Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((key) => [key, value[key]]),
			)
		})
		return this.ctx.storage.transactionSync(() => {
			const [existing] = this.sql.exec(
				'SELECT seq, payload FROM worker_journal WHERE event_id = ?',
				event.eventId,
			)
			if (existing) {
				if (!onlyIfMissing && this.payload(existing) !== payload) return new Response(null, { status: 409 })
				return Response.json(existing.seq)
			}
			// Keep UTF-8 rows below workerd's per-row SQLite limit while preserving large Bash outputs.
			const chunks = []
			for (let offset = 0; offset < payload.length; ) {
				let end = Math.min(offset + 256 * 1024, payload.length)
				const last = payload.charCodeAt(end - 1)
				if (end < payload.length && last >= 0xd800 && last <= 0xdbff) end--
				chunks.push(payload.slice(offset, end))
				offset = end
			}
			const { seq } = this.sql
				.exec(
					`INSERT INTO worker_journal(event_id, session_id, event_type, role, tool_call_id, tool_result_for_id, recovery_payload, payload)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
					event.eventId,
					event.sessionId,
					event.eventType,
					event.role,
					event.toolCallId ?? null,
					event.toolResultForId ?? null,
					payload.length > 32_000 ? recoveryExcerpt(event, payload, 32_000) : null,
					chunks[0],
				)
				.one()
			for (let part = 1; part < chunks.length; part++) {
				this.sql.exec(
					'INSERT INTO worker_journal_chunks(seq, part, payload) VALUES (?, ?, ?)',
					seq,
					part,
					chunks[part],
				)
			}
			return Response.json(seq, { status: 201 })
		})
	}

	readJournal(url) {
		const after = Number(url.searchParams.get('after') ?? 0)
		const limit = Number(url.searchParams.get('limit') ?? 100)
		if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			return new Response(null, { status: 400 })
		}
		const entries = []
		let size = 0
		for (const row of this.sql.exec(
			'SELECT seq, payload FROM worker_journal WHERE seq > ? ORDER BY seq LIMIT ?',
			after,
			limit,
		)) {
			const payload = this.payload(row)
			entries.push(`{"seq":${row.seq},"event":${payload}}`)
			size += payload.length
			if (size >= 1024 * 1024) break
		}
		return new Response('[' + entries.join(',') + ']', { headers: { 'content-type': 'application/json' } })
	}

	missingJournalEvents(ids) {
		if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string')) {
			return new Response(null, { status: 400 })
		}
		const rows = this.sql.exec(
			`SELECT value FROM json_each(?) AS ids
			WHERE NOT EXISTS (SELECT 1 FROM worker_journal WHERE event_id = ids.value)`,
			JSON.stringify(ids),
		)
		return Response.json(Array.from(rows, (row) => row.value))
	}

	readJournalTail(url) {
		const budget = Number(url.searchParams.get('maxChars') ?? 32_000)
		if (!Number.isSafeInteger(budget) || budget < 1024 || budget > 128_000)
			return new Response(null, { status: 400 })

		const [latest] = this.sql.exec(`SELECT ${recoveryColumns} FROM worker_journal ORDER BY seq DESC LIMIT 1`)
		if (!latest) return Response.json([])
		const [result] = this.sql.exec(`SELECT ${recoveryColumns}, tool_result_for_id, session_id FROM worker_journal
			WHERE tool_result_for_id IS NOT NULL ORDER BY seq DESC LIMIT 1`)
		const [call] = result
			? this.sql.exec(
					`SELECT ${recoveryColumns} FROM worker_journal
			WHERE session_id = ? AND tool_call_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1`,
					result.session_id,
					result.tool_result_for_id,
					result.seq,
				)
			: []
		const entries = new Map()
		let remaining = budget - 2
		function add(row, max) {
			if (entries.has(row.seq)) return true
			const prefix = `{"seq":${row.seq},"event":`
			const excerpt = recoveryExcerpt(JSON.parse(row.context), row.context, max - prefix.length - 2)
			const entry = prefix + excerpt + '}'
			if (entry.length + 1 > max) return false
			entries.set(row.seq, entry)
			remaining -= entry.length + 1
			return true
		}
		// Reserve space for the last completed tool and its input, even with intervening subagent events.
		const priority = [latest]
		const [instruction] = this.sql.exec(
			`SELECT ${recoveryColumns} FROM worker_journal
			WHERE role='user' AND event_type='message' AND json_extract(COALESCE(recovery_payload,payload), '$.content') != ?
			ORDER BY seq DESC LIMIT 1`,
			'Resume the worker from its execution journal.',
		)
		if (instruction && instruction.seq !== latest.seq) priority.push(instruction)
		if (result && result.seq !== latest.seq) priority.push(result)
		if (call && call.seq !== latest.seq) priority.push(call)
		for (const [i, row] of priority.entries()) add(row, Math.floor(remaining / (priority.length - i)))
		for (const row of this.sql.exec(`SELECT ${recoveryColumns} FROM worker_journal ORDER BY seq DESC`)) {
			if (remaining < 320 || !add(row, remaining)) break
		}
		const ordered = [...entries].sort(([a], [b]) => a - b).map(([, value]) => value)
		return new Response('[' + ordered.join(',') + ']', { headers: { 'content-type': 'application/json' } })
	}

	async fetch(request) {
		const storage = this.ctx.storage
		const url = new URL(request.url)
		const [, taskId, route] = url.pathname.split('/')
		if ((request.method === 'PUT' || route === 'script-submit') && !this.identified) {
			this.sql.exec('INSERT OR IGNORE INTO worker_identity(task_id) VALUES (?)', taskId)
			this.identified = true
		}
		if (route?.startsWith('script-')) {
			const action = route.slice(7)
			const args = action === 'claim' ? {} : await request.json()
			if (action === 'mode' && args.mode === this.scripts.mode()) return new Response(null, { status: 204 })
			if (action === 'submit' || action === 'resume' || action === 'mode') {
				// Arm the wakeup before acknowledging durable work. Fence idle-alarm cleanup while changing the queue.
				return this.ctx.blockConcurrencyWhile(async () => {
					await storage.setAlarm(Date.now())
					return this.scripts.handle(action, args)
				})
			}
			return this.scripts.handle(action, args)
		}
		if (route === 'journal-tail') return this.readJournalTail(url)
		if (route === 'journal-missing') return this.missingJournalEvents(await request.json())
		if (route === 'journal') {
			if (request.method === 'GET') return this.readJournal(url)
			return this.appendJournal(await request.json(), url.searchParams.get('onlyIfMissing') === 'true')
		}
		await storage.transaction(async (tx) => {
			await tx.put('enrollment', ((await tx.get('enrollment')) ?? 0) + 1)
			if ((await tx.get('taskId')) === taskId && (await tx.getAlarm()) !== null) return
			await tx.put('taskId', taskId)
			await tx.setAlarm(Date.now())
		})
		return new Response(null, { status: 204 })
	}

	async alarm() {
		const storage = this.ctx.storage
		const poll = Number(this.env.POLL_MS)
		await storage.setAlarm(Date.now() + poll)
		const taskId = await storage.get('taskId')
		this.scripts.expire(Date.now())
		const due = this.scripts.nextWake()
		const actions = []
		if (due !== null && due <= Date.now()) {
			const { task_id: workerId } = this.sql.exec('SELECT task_id FROM worker_identity').one()
			actions.push(
				this.env.API.fetch('http://supervisor/scripts/' + workerId, {
					method: 'POST',
					headers: { authorization: 'Bearer ' + this.env.TOKEN },
				}).then((response) => {
					if (!response.ok) throw new Error('Script dispatch returned ' + response.status)
				}),
			)
		}
		if (taskId) actions.push(this.reconcileAgent(taskId))
		const outcomes = await Promise.allSettled(actions)
		await this.ctx.blockConcurrencyWhile(async () => {
			const watching = await storage.get('taskId')
			const next = this.scripts.nextWake()
			if (!watching && next === null) await storage.deleteAlarm()
			else {
				const nextPoll = Date.now() + poll
				await storage.setAlarm(
					Math.min(watching ? nextPoll : Infinity, next === null ? Infinity : Math.max(nextPoll, next)),
				)
			}
		})
		for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
	}

	async reconcileAgent(taskId) {
		const storage = this.ctx.storage
		const enrollment = await storage.get('enrollment')
		const budget = (await storage.get('budget')) ?? { attempts: 0, next: 0 }
		let policy = 'recover'
		if (budget.attempts >= 3) policy = 'exhausted'
		else if (Date.now() < budget.next) policy = 'cooldown'
		let recoveryId
		if (policy === 'recover') {
			recoveryId = await storage.get('recoveryId')
			if (!recoveryId) {
				recoveryId = crypto.randomUUID()
				await storage.put('recoveryId', recoveryId)
			}
		}
		const headers = { authorization: 'Bearer ' + this.env.TOKEN, 'x-recovery-policy': policy }
		if (recoveryId) headers['x-recovery-id'] = recoveryId
		const response = await this.env.API.fetch('http://supervisor/' + taskId, {
			method: 'POST',
			headers,
		})
		if (!response.ok) throw new Error('Worker reconciliation returned ' + response.status)
		const result = await response.text()
		await storage.transaction(async (tx) => {
			if (result === 'inactive' && (await tx.get('enrollment')) === enrollment) {
				await tx.delete(['taskId', 'budget'])
			} else if (result === 'recovered') {
				await tx.put('budget', { attempts: budget.attempts + 1, next: Date.now() + 60_000 })
			}
			if (recoveryId) await tx.delete('recoveryId')
		})
	}
}

export default {
	fetch(request, env) {
		if (request.headers.get('authorization') !== 'Bearer ' + env.TOKEN) return new Response(null, { status: 403 })
		const [, taskId, route = '', ...rest] = new URL(request.url).pathname.split('/')
		if (!/^[0-9a-f-]{36}$/i.test(taskId) || rest.length || !Object.hasOwn(journalActions, route)) {
			return new Response(null, { status: 404 })
		}
		if (!journalActions[route].includes(request.method)) return new Response(null, { status: 405 })
		return env.JOBS.getByName(taskId).fetch(request)
	},
}
