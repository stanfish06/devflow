import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import * as Schema from 'effect/Schema'

import type { RecoveryPolicy } from './worker-control'

export type Reconcile = (
	taskId: string,
	policy: RecoveryPolicy,
	recoveryId?: string,
) => Promise<'watching' | 'recovered' | 'inactive'>

export class WorkerRuntimeHttpError extends Error {
	constructor(
		readonly status: number,
		method: string,
		path: string,
	) {
		super('Worker supervisor ' + method + ' ' + path + ' returned ' + status)
	}
}

const JournalEvent = Schema.StructWithRest(
	Schema.Struct({
		eventId: Schema.String,
		sessionId: Schema.String,
		eventType: Schema.String,
		role: Schema.String,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
)
const JournalEntry = Schema.Struct({ seq: Schema.Int, event: JournalEvent })
const journalEntries = Schema.decodeUnknownSync(Schema.mutable(Schema.Array(JournalEntry)))
const journalIds = Schema.decodeUnknownSync(Schema.mutable(Schema.Array(Schema.String)))
const journalSequence = Schema.decodeUnknownSync(Schema.Int)

export type WorkerJournalEvent = typeof JournalEvent.Type
export type WorkerJournalEntry = typeof JournalEntry.Type

const scriptStatus = Schema.Struct({
	jobId: Schema.String,
	status: Schema.Literals(['queued', 'running', 'paused', 'completed', 'failed', 'killed']),
	onInterrupt: Schema.Literals(['pause', 'retry']),
	version: Schema.Int,
	attempts: Schema.Int,
	state: Schema.Json,
	result: Schema.Json,
	error: Schema.NullOr(Schema.String),
})
const scriptClaim = Schema.Struct({
	jobId: Schema.String,
	lease: Schema.String,
	source: Schema.String,
	input: Schema.Json,
	version: Schema.Int,
	state: Schema.Json,
})
const scriptCheckpoint = Schema.Struct({ version: Schema.Int, state: Schema.Json, output: Schema.Json })
const decodeStatus = Schema.decodeUnknownSync(scriptStatus)
const decodeOptionalStatus = Schema.decodeUnknownSync(Schema.NullOr(scriptStatus))
const decodeJobPage = Schema.decodeUnknownSync(Schema.Array(scriptStatus))
const decodeClaim = Schema.decodeUnknownSync(Schema.NullOr(scriptClaim))
const decodeCheckpoints = Schema.decodeUnknownSync(Schema.Array(scriptCheckpoint))

export type ScriptJson = typeof Schema.Json.Type
export type ScriptStatus = typeof scriptStatus.Type
export type ScriptClaim = typeof scriptClaim.Type
export type ScriptCheckpoint = typeof scriptCheckpoint.Type
export interface ScriptSubmission {
	jobId: string
	source: string
	input: ScriptJson
	onInterrupt?: 'pause' | 'retry'
}

export async function startWorkerRuntime(
	directory: string,
	reconcile: Reconcile,
	pollMs = 5_000,
	dispatchScripts?: (taskId: string) => Promise<void>,
	leaseMs = 30_000,
) {
	if (!Number.isSafeInteger(pollMs) || pollMs < 1 || !Number.isSafeInteger(leaseMs) || leaseMs < 1) {
		throw new Error('Invalid worker scheduling interval')
	}
	const token = randomBytes(32).toString('hex')
	const bridge = createServer(async (request, response) => {
		const taskId = request.url?.slice(1)
		if (request.headers.authorization !== 'Bearer ' + token) {
			response.writeHead(403).end()
			return
		}
		const scriptWorker = /^\/scripts\/([0-9a-f-]{36})$/i.exec(request.url ?? '')?.[1]
		if (request.method === 'POST' && scriptWorker) {
			try {
				if (!dispatchScripts) throw new Error('Worker script dispatcher unavailable')
				await dispatchScripts(scriptWorker)
				response.writeHead(204).end()
			} catch (error) {
				console.error('Worker script dispatch failed', scriptWorker, error)
				response.writeHead(503).end()
			}
			return
		}
		const policy = request.headers['x-recovery-policy']
		if (
			request.method !== 'POST' ||
			!taskId ||
			!/^[0-9a-f-]{36}$/i.test(taskId) ||
			(policy !== 'recover' && policy !== 'cooldown' && policy !== 'exhausted')
		) {
			response.writeHead(404).end()
			return
		}
		try {
			const receipt = request.headers['x-recovery-id']
			if (typeof receipt === 'string' && /^[0-9a-f-]{36}$/i.test(receipt))
				response.end(await reconcile(taskId, policy, receipt))
			else response.end(await reconcile(taskId, policy))
		} catch (error) {
			console.error('Worker reconciliation failed', taskId, error)
			response.writeHead(503).end()
		}
	})
	const binary = (createRequire(import.meta.url)('workerd') as { default: string }).default
	const host = fileURLToPath(new URL('./worker-supervisor-exec.py', import.meta.url))
	const [source, scripts] = await Promise.all([
		readFile(new URL('./worker-supervisor-job.js', import.meta.url), 'utf8'),
		readFile(new URL('./worker-supervisor-scripts.js', import.meta.url), 'utf8'),
	])
	await mkdir(join(directory, 'state'), { recursive: true, mode: 0o700 })
	await new Promise<void>((resolve, reject) => {
		bridge.once('error', reject)
		bridge.listen(0, '127.0.0.1', resolve)
	})
	const closeBridge = () => {
		bridge.close()
		bridge.closeAllConnections()
	}
	const bridgePort = (bridge.address() as AddressInfo).port
	const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "supervisor", worker = (
      compatibilityDate = "2026-11-27",
      modules = [(name = "job.js", esModule = ${JSON.stringify(source)}), (name = "scripts.js", esModule = ${JSON.stringify(scripts)})],
      bindings = [
        (name = "JOBS", durableObjectNamespace = "Job"),
        (name = "API", service = "api"),
        (name = "TOKEN", text = "${token}"),
        (name = "POLL_MS", text = "${pollMs}"),
        (name = "LEASE_MS", text = "${leaseMs}")
      ],
      durableObjectNamespaces = [(className = "Job", uniqueKey = "devflow-supervised-task-v1", enableSql = true)],
      durableObjectStorage = (localDisk = "state")
    )),
    (name = "state", disk = (path = "state", writable = true)),
    (name = "api", external = (address = "127.0.0.1:${bridgePort}", http = ()))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "supervisor")]
);\n`
	const configName = 'supervisor-' + randomBytes(16).toString('hex') + '.capnp'
	try {
		await writeFile(join(directory, configName), config, { mode: 0o600, flag: 'wx' })
		const child = spawn('python3', [host, binary, 'serve', configName, '--control-fd=1'], {
			detached: true,
			cwd: directory,
			stdio: ['pipe', 'pipe', 'inherit'],
		})
		let running = true
		const exited = new Promise<void>((resolve) => {
			child.once('close', () => {
				running = false
				closeBridge()
				resolve()
			})
		})
		async function stop() {
			child.stdin.end()
			child.kill('SIGTERM')
			const deadline = setTimeout(() => child.kill('SIGKILL'), 2_000)
			try {
				await exited
			} finally {
				clearTimeout(deadline)
			}
		}
		const lines = createInterface({ input: child.stdout })
		const ready = new Promise<number>((resolve, reject) => {
			child.once('error', reject)
			void exited.then(() => reject(new Error('Worker supervisor process exited')))
			lines.on('line', (line: string) => {
				try {
					const status = JSON.parse(line) as { event: string; socket: string; port: number }
					if (status.event === 'listen' && status.socket === 'http' && status.port > 0) resolve(status.port)
				} catch (error) {
					reject(error)
				}
			})
		})
		const timeout = new AbortController()
		try {
			const port = await Promise.race([
				ready,
				delay(10_000, undefined, { signal: timeout.signal }).then(() => {
					throw new Error('Worker supervisor listen timeout')
				}),
			])
			async function request(taskId: string, path: string, method: string, body?: string): Promise<unknown> {
				const response = await fetch(`http://127.0.0.1:${port}/${encodeURIComponent(taskId)}${path}`, {
					method,
					headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
					signal: AbortSignal.timeout(10_000),
					body,
				})
				if (!response.ok) {
					await response.body?.cancel()
					throw new WorkerRuntimeHttpError(response.status, method, path)
				}
				return response.status === 204 ? null : response.json()
			}
			return {
				get running() {
					return running
				},
				async enroll(taskId: string) {
					await request(taskId, '', 'PUT')
				},
				async appendJournal(
					taskId: string,
					event: WorkerJournalEvent,
					options?: { onlyIfMissing: boolean },
				): Promise<number> {
					const path = options?.onlyIfMissing ? '/journal?onlyIfMissing=true' : '/journal'
					return journalSequence(await request(taskId, path, 'PUT', JSON.stringify(event)))
				},
				async missingJournalEvents(taskId: string, eventIds: string[]): Promise<string[]> {
					return journalIds(await request(taskId, '/journal-missing', 'POST', JSON.stringify(eventIds)))
				},
				async readJournalTail(taskId: string, maxChars = 32_000): Promise<WorkerJournalEntry[]> {
					return journalEntries(await request(taskId, `/journal-tail?maxChars=${maxChars}`, 'GET'))
				},
				async readJournal(taskId: string, after = 0, limit = 100): Promise<WorkerJournalEntry[]> {
					return journalEntries(await request(taskId, `/journal?after=${after}&limit=${limit}`, 'GET'))
				},
				async submitScript(taskId: string, submission: ScriptSubmission): Promise<ScriptStatus> {
					return decodeStatus(await request(taskId, '/script-submit', 'POST', JSON.stringify(submission)))
				},
				async readScript(taskId: string, jobId: string): Promise<ScriptStatus | null> {
					return decodeOptionalStatus(
						await request(taskId, '/script-read', 'POST', JSON.stringify({ jobId })),
					)
				},
				async listScripts(taskId: string, afterJobId = '', limit = 50) {
					return decodeJobPage(
						await request(taskId, '/script-list', 'POST', JSON.stringify({ afterJobId, limit })),
					)
				},
				async claimScript(taskId: string): Promise<ScriptClaim | null> {
					return decodeClaim(await request(taskId, '/script-claim', 'POST'))
				},
				async renewScript(taskId: string, jobId: string, lease: string) {
					await request(taskId, '/script-renew', 'POST', JSON.stringify({ jobId, lease }))
				},
				async checkpointScript(
					taskId: string,
					jobId: string,
					lease: string,
					version: number,
					state: ScriptJson,
					output: ScriptJson,
				) {
					const body = JSON.stringify({ jobId, lease, version, state, output })
					try {
						await request(taskId, '/script-checkpoint', 'POST', body)
					} catch (error) {
						if (error instanceof WorkerRuntimeHttpError && error.status < 500) throw error
						// SQLite accepts replay of the same lease, version, state, and output after a lost reply.
						await request(taskId, '/script-checkpoint', 'POST', body)
					}
				},
				async finishScript(
					taskId: string,
					jobId: string,
					lease: string,
					outcome: { result: ScriptJson } | { error: string },
				) {
					await request(taskId, '/script-finish', 'POST', JSON.stringify({ jobId, lease, ...outcome }))
				},
				async scriptCheckpoints(taskId: string, jobId: string, after = 0, limit = 50) {
					return decodeCheckpoints(
						await request(taskId, '/script-history', 'POST', JSON.stringify({ jobId, after, limit })),
					)
				},
				async resumeScript(taskId: string, jobId: string): Promise<ScriptStatus> {
					return decodeStatus(await request(taskId, '/script-resume', 'POST', JSON.stringify({ jobId })))
				},
				async setScriptMode(taskId: string, mode: 'running' | 'paused' | 'killed') {
					await request(taskId, '/script-mode', 'POST', JSON.stringify({ mode }))
				},
				stop,
			}
		} catch (error) {
			await stop()
			throw error
		} finally {
			timeout.abort()
			lines.close()
		}
	} catch (error) {
		closeBridge()
		throw error
	} finally {
		await rm(join(directory, configName), { force: true })
	}
}
