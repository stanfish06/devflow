// Persist script definitions, leases, and checkpoints in the owning worker's SQLite file.
const encoder = new TextEncoder()
const sourceBytes = 256 * 1024
const jsonBytes = 128 * 1024
const statusColumns = `job_id, status, on_interrupt, version, attempts, result_json, error,
	(SELECT state_json FROM worker_script_checkpoints WHERE job_id = j.job_id AND version = j.version) AS state_json`
export const scriptActions = [
	'submit',
	'claim',
	'renew',
	'checkpoint',
	'finish',
	'read',
	'list',
	'resume',
	'history',
	'mode',
]
const empty = () => new Response(null, { status: 204 })
const reject = (status, message) => new Response(message, { status })
const validId = (id) => typeof id === 'string' && id.length > 0 && encoder.encode(id).length <= 128
const validPage = (n) => Number.isSafeInteger(n) && n > 0 && n <= 100

function encodeValue(value) {
	if (value === undefined) return undefined
	// Compare JSON by content across repeated writes, including objects with reordered keys.
	const encoded = JSON.stringify(value, (_, item) => {
		if (!item || typeof item !== 'object' || Array.isArray(item)) return item
		return Object.fromEntries(
			Object.keys(item)
				.sort()
				.map((key) => [key, item[key]]),
		)
	})
	return encoder.encode(encoded).length <= jsonBytes ? encoded : undefined
}

function statusOf(row) {
	return {
		jobId: row.job_id,
		status: row.status,
		onInterrupt: row.on_interrupt,
		version: row.version,
		state: row.state_json === null ? null : JSON.parse(row.state_json),
		attempts: row.attempts,
		result: row.result_json === null ? null : JSON.parse(row.result_json),
		error: row.error,
	}
}

// Bound each paginated reply even when a page contains large checkpoint payloads.
function page(rows, convert) {
	const entries = []
	let size = 0
	for (const row of rows) {
		const entry = convert(row)
		entries.push(entry)
		size += JSON.stringify(entry).length
		if (size >= 1024 * 1024) break
	}
	return Response.json(entries)
}

export class WorkerScripts {
	constructor(storage, leaseMs) {
		this.storage = storage
		this.sql = storage.sql
		this.leaseMs = leaseMs
		this.sql.exec(`CREATE TABLE IF NOT EXISTS worker_script_jobs(
			job_id TEXT PRIMARY KEY, source TEXT NOT NULL, input_json TEXT NOT NULL, on_interrupt TEXT NOT NULL,
			status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, crashes INTEGER NOT NULL DEFAULT 0,
			version INTEGER NOT NULL DEFAULT 0, ready_at INTEGER NOT NULL DEFAULT 0,
			lease TEXT, expires INTEGER, result_json TEXT, error TEXT)`)
		this.sql.exec('CREATE INDEX IF NOT EXISTS worker_script_queue ON worker_script_jobs(status, ready_at, expires)')
		this.sql.exec(`CREATE TABLE IF NOT EXISTS worker_script_checkpoints(
			job_id TEXT NOT NULL REFERENCES worker_script_jobs(job_id), version INTEGER NOT NULL,
			state_json TEXT NOT NULL, output_json TEXT NOT NULL, PRIMARY KEY(job_id, version))`)
		this.sql.exec(
			'CREATE TABLE IF NOT EXISTS worker_script_mode(id INTEGER PRIMARY KEY CHECK(id = 1), mode TEXT NOT NULL)',
		)
	}

	mode() {
		return [...this.sql.exec('SELECT mode FROM worker_script_mode WHERE id=1')][0]?.mode ?? 'running'
	}

	expire(now) {
		this.sql.exec(
			`UPDATE worker_script_jobs SET
			status = CASE WHEN on_interrupt = 'pause' THEN 'paused' WHEN crashes >= 2 THEN 'failed' ELSE 'queued' END,
			crashes = crashes + 1, ready_at = ? + 1000 * (1 << min(crashes, 2)), lease = NULL, expires = NULL,
			error = 'Executor lease expired'
			WHERE status = 'running' AND expires <= ?`,
			now,
			now,
		)
	}

	// The earliest queued job or expiring lease determines when an idle agent's worker must wake.
	nextWake() {
		const mode = this.mode()
		if (mode === 'killed') return null
		// A PostgreSQL resume or unarchive can commit while this process is down.
		// Queued work on a paused worker keeps its reconciliation alarm alive.
		if (mode === 'paused')
			return (
				this.sql.exec("SELECT 0 AS at FROM worker_script_jobs WHERE status='queued' LIMIT 1").toArray()[0]
					?.at ?? null
			)
		return this.sql
			.exec(`SELECT min(CASE WHEN status='queued' THEN ready_at ELSE expires END) AS at
			FROM worker_script_jobs WHERE status IN ('queued','running')`)
			.one().at
	}

	read(jobId) {
		const [row] = this.sql.exec('SELECT ' + statusColumns + ' FROM worker_script_jobs j WHERE job_id = ?', jobId)
		return row ? statusOf(row) : null
	}

	handle(action, args) {
		if (!args || typeof args !== 'object' || Array.isArray(args)) return reject(400, 'Invalid script request')
		const now = Date.now()
		return this.storage.transactionSync(() => {
			this.expire(now)
			if (action === 'claim') return this.claim(now)
			if (action === 'mode') return this.setMode(args.mode)
			if (action === 'list') {
				if (!validPage(args.limit) || typeof args.afterJobId !== 'string')
					return reject(400, 'Invalid job cursor')
				return page(
					this.sql.exec(
						'SELECT ' +
							statusColumns +
							' FROM worker_script_jobs j WHERE job_id > ? ORDER BY job_id LIMIT ?',
						args.afterJobId,
						args.limit,
					),
					statusOf,
				)
			}
			if (!validId(args.jobId)) return reject(400, 'Invalid job ID')
			if (action === 'submit') return this.submit(args)
			if (action === 'read') return Response.json(this.read(args.jobId))
			const [row] = this.sql.exec(
				'SELECT status, lease, version, result_json, error FROM worker_script_jobs WHERE job_id = ?',
				args.jobId,
			)
			if (!row) return reject(404, 'Unknown script')
			if (action === 'history') {
				if (!validPage(args.limit) || !Number.isSafeInteger(args.after) || args.after < 0)
					return reject(400, 'Invalid checkpoint cursor')
				return page(
					this.sql.exec(
						'SELECT version,state_json,output_json FROM worker_script_checkpoints WHERE job_id=? AND version>? ORDER BY version LIMIT ?',
						args.jobId,
						args.after,
						args.limit,
					),
					(entry) => ({
						version: entry.version,
						state: JSON.parse(entry.state_json),
						output: JSON.parse(entry.output_json),
					}),
				)
			}
			if (action === 'resume') {
				if (this.mode() !== 'running' || !['paused', 'running', 'queued'].includes(row.status))
					return reject(409, 'Worker or job cannot resume')
				this.sql.exec(
					"UPDATE worker_script_jobs SET status='queued', ready_at=0, error=NULL, crashes=0 WHERE job_id=? AND status='paused'",
					args.jobId,
				)
				return Response.json(this.read(args.jobId))
			}
			if (typeof args.lease !== 'string' || row.lease !== args.lease) return reject(409, 'Stale script lease')
			if (action === 'finish') return this.finish(args, row)
			if (row.status !== 'running') return reject(409, 'Script has stopped')
			if (action === 'renew') {
				this.sql.exec('UPDATE worker_script_jobs SET expires=? WHERE job_id=?', now + this.leaseMs, args.jobId)
				return empty()
			}
			return this.checkpoint(args, row, now)
		})
	}

	submit({ jobId, source, input, onInterrupt = 'pause' }) {
		if (
			typeof source !== 'string' ||
			!source.trim() ||
			encoder.encode(source).length > sourceBytes ||
			!['pause', 'retry'].includes(onInterrupt)
		)
			return reject(400, 'Invalid source or interrupt policy')
		const payload = encodeValue(input)
		if (payload === undefined) return reject(400, 'Invalid input or input too large')
		const [existing] = this.sql.exec(
			'SELECT source,input_json,on_interrupt FROM worker_script_jobs WHERE job_id=?',
			jobId,
		)
		if (
			existing &&
			(existing.source !== source || existing.input_json !== payload || existing.on_interrupt !== onInterrupt)
		)
			return reject(409, 'Job ID already has a different definition')
		if (!existing) {
			if (this.mode() !== 'running') return reject(409, 'Worker is paused or killed')
			this.sql.exec(
				"INSERT INTO worker_script_jobs(job_id,source,input_json,on_interrupt,status) VALUES(?,?,?,?,'queued')",
				jobId,
				source,
				payload,
				onInterrupt,
			)
		}
		return Response.json(this.read(jobId), { status: existing ? 200 : 201 })
	}

	claim(now) {
		if (this.mode() !== 'running') return Response.json(null)
		const [row] = this.sql.exec(
			`SELECT job_id, source, input_json, version,
			(SELECT state_json FROM worker_script_checkpoints WHERE job_id = j.job_id AND version = j.version) AS state_json
			FROM worker_script_jobs j WHERE status='queued' AND ready_at<=? ORDER BY ready_at,rowid LIMIT 1`,
			now,
		)
		if (!row) return Response.json(null)
		const lease = crypto.randomUUID()
		this.sql.exec(
			"UPDATE worker_script_jobs SET status='running', attempts=attempts+1, lease=?, expires=?, error=NULL WHERE job_id=?",
			lease,
			now + this.leaseMs,
			row.job_id,
		)
		return Response.json({
			jobId: row.job_id,
			source: row.source,
			input: JSON.parse(row.input_json),
			version: row.version,
			state: row.state_json === null ? null : JSON.parse(row.state_json),
			lease,
		})
	}

	checkpoint(args, row, now) {
		if (!Number.isSafeInteger(args.version) || args.version < 1) return reject(400, 'Invalid checkpoint version')
		const state = encodeValue(args.state)
		const output = encodeValue(args.output)
		if (state === undefined || output === undefined)
			return reject(400, 'Invalid checkpoint or checkpoint too large')
		if (args.version <= row.version) {
			const existing = this.sql
				.exec(
					'SELECT state_json,output_json FROM worker_script_checkpoints WHERE job_id=? AND version=?',
					args.jobId,
					args.version,
				)
				.one()
			return existing.state_json === state && existing.output_json === output
				? empty()
				: reject(409, 'Conflicting checkpoint replay')
		}
		if (args.version !== row.version + 1) return reject(409, 'Checkpoint version is not next')
		this.sql.exec(
			'INSERT INTO worker_script_checkpoints(job_id,version,state_json,output_json) VALUES(?,?,?,?)',
			args.jobId,
			args.version,
			state,
			output,
		)
		this.sql.exec(
			'UPDATE worker_script_jobs SET version=?, crashes=0, expires=? WHERE job_id=?',
			args.version,
			now + this.leaseMs,
			args.jobId,
		)
		return empty()
	}

	finish(args, row) {
		const success = Object.hasOwn(args, 'result')
		if (success === Object.hasOwn(args, 'error')) return reject(400, 'Expected one script outcome')
		const result = success ? encodeValue(args.result) : null
		const error = success ? null : args.error
		if (result === undefined || (!success && (typeof error !== 'string' || encoder.encode(error).length > 8192)))
			return reject(400, 'Invalid script outcome')
		const status = success ? 'completed' : 'failed'
		if (row.status !== 'running') {
			return row.status === status && row.result_json === result && row.error === error
				? empty()
				: reject(409, 'Script already finished')
		}
		this.sql.exec(
			'UPDATE worker_script_jobs SET status=?, expires=NULL,result_json=?,error=? WHERE job_id=?',
			status,
			result,
			error,
			args.jobId,
		)
		return empty()
	}

	setMode(mode) {
		if (!['paused', 'killed', 'running'].includes(mode)) return reject(400, 'Invalid worker mode')
		if (this.mode() === 'killed' && mode !== 'killed') return reject(409, 'Worker was killed')
		this.sql.exec(
			'INSERT INTO worker_script_mode(id,mode) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode',
			mode,
		)
		if (mode === 'killed')
			this.sql.exec(
				"UPDATE worker_script_jobs SET status='killed',lease=NULL,expires=NULL WHERE status IN ('queued','running','paused')",
			)
		if (mode === 'paused')
			this.sql.exec(
				"UPDATE worker_script_jobs SET status='queued',ready_at=0,lease=NULL,expires=NULL WHERE status='running'",
			)
		return empty()
	}
}
