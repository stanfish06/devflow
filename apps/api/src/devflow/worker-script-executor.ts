import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readdir, rmdir, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { Schema } from 'effect'

import {
	WorkerRuntimeHttpError,
	type ScriptClaim,
	type ScriptJson,
	type startWorkerRuntime,
} from './worker-supervisor-runtime'

type Runtime = Awaited<ReturnType<typeof startWorkerRuntime>>
const checkpointBody = Schema.decodeUnknownSync(
	Schema.Struct({ version: Schema.Int, state: Schema.Json, output: Schema.Json }),
)
const outcomeBody = Schema.decodeUnknownSync(
	Schema.Union([Schema.Struct({ result: Schema.Json }), Schema.Struct({ error: Schema.String })]),
)
const bodyLimit = 1024 * 1024
const binary = (createRequire(import.meta.url)('workerd') as { default: string }).default
const host = fileURLToPath(new URL('./worker-supervisor-host.mjs', import.meta.url))

// Only the checkpoint binding for this one lease is available to submitted code.
const entry = `
import run from './script.js'
export default {
  async fetch(request, env) {
    if (request.method !== 'POST' || request.headers.get('authorization') !== env.TOKEN)
      return new Response(null, {status: 403})
    const initial = await request.json()
    let version = initial.version, state = initial.state, pending
    const job = Object.freeze({
      input: initial.input,
      get checkpoint() { return structuredClone(state) },
      get version() { return version },
      async commit(next, output = null) {
        if (pending) throw new Error('Await the previous checkpoint before committing again')
        if (next === undefined) throw new Error('A checkpoint needs JSON state')
        const body = JSON.stringify({version: version + 1, state: next, output})
        pending = env.CHECKPOINT.fetch('http://checkpoint/commit', {
          method: 'POST', headers: {authorization: env.TOKEN}, body
        }).then(async response => {
          if (!response.ok) throw new Error('Checkpoint rejected (' + response.status + ')')
          state = JSON.parse(body).state
          version++
          return version
        })
        try { return await pending } finally { pending = undefined }
      }
    })
    try {
      const result = await run(job)
      if (pending) await pending
      return Response.json({result: result ?? null})
    } catch (error) {
      return Response.json({error: String(error?.message ?? error).slice(0, 2000)})
    }
  }
}
`
async function readLimited(parts: AsyncIterable<Uint8Array>, maxBytes: number) {
	let bytes = 0
	const chunks: Uint8Array[] = []
	for await (const chunk of parts) {
		bytes += chunk.byteLength
		if (bytes > maxBytes) return undefined
		chunks.push(chunk)
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
	} catch {
		return undefined
	}
}

// After a host crash only remove files from our private, abandoned attempt directories.
export async function reapScriptAttempts() {
	const root = tmpdir()
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const owner = /^devflow-script-[a-z0-9-]+-p([1-9][0-9]*)-[a-zA-Z0-9]{6}$/.exec(entry.name)
		if (!entry.isDirectory() || !owner) continue
		const dir = join(root, entry.name)
		try {
			const stat = await lstat(dir)
			if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) continue
			try {
				process.kill(Number(owner[1]), 0)
				continue
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
			}
			for (const file of ['attempt.capnp', 'entry.js', 'script.js']) {
				try {
					await unlink(join(dir, file))
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
				}
			}
			await rmdir(dir)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
				console.warn('Could not reap a worker attempt directory', entry.name)
		}
	}
}

/** A process death leaves the lease to expire. Only a reported script outcome finishes the job. */
export async function executeWorkerScript(
	runtime: Runtime,
	workerId: string,
	claim: ScriptClaim,
	stop: AbortSignal,
	heartbeatMs = 8_000,
	idleMs = 300_000,
	isRunnable?: () => Promise<boolean>,
	workerdBinary = binary,
) {
	const directory = await mkdtemp(
		join(
			tmpdir(),
			'devflow-script-' +
				(/^[a-z0-9-]{1,64}$/i.test(claim.jobId) ? claim.jobId : 'job') +
				'-p' +
				process.pid +
				'-',
		),
	)
	const controller = new AbortController()
	const interrupt = () => controller.abort()
	stop.addEventListener('abort', interrupt, { once: true })
	if (stop.aborted) interrupt()
	let idleExpired = false
	let pendingCheckpoints = 0
	const idle = setTimeout(() => {
		// A checkpoint with an outstanding acknowledgement may already be committed.
		idleExpired = pendingCheckpoints === 0
		interrupt()
	}, idleMs)
	let renewing = false
	const heartbeat = setInterval(async () => {
		if (renewing) return
		renewing = true
		try {
			if (isRunnable && !(await isRunnable())) {
				interrupt()
				return
			}
			await runtime.renewScript(workerId, claim.jobId, claim.lease)
		} catch {
			interrupt()
		} finally {
			renewing = false
		}
	}, heartbeatMs)
	const token = randomUUID()
	const bridge = createServer(async (request, response) => {
		if (
			request.method !== 'POST' ||
			request.url !== '/commit' ||
			request.headers.authorization !== token ||
			controller.signal.aborted
		) {
			response.writeHead(403).end()
			return
		}
		let checkpoint
		try {
			checkpoint = checkpointBody(await readLimited(request, bodyLimit))
		} catch {
			response.writeHead(400).end()
			return
		}
		pendingCheckpoints++
		try {
			await runtime.checkpointScript(
				workerId,
				claim.jobId,
				claim.lease,
				checkpoint.version,
				checkpoint.state,
				checkpoint.output,
			)
			if (!controller.signal.aborted) idle.refresh()
			response.writeHead(204).end()
		} catch (error) {
			if (error instanceof WorkerRuntimeHttpError && error.status === 400) {
				response.writeHead(400).end()
				return
			}
			// An expired lease or unknown acknowledgement may already have advanced durable state.
			interrupt()
			response.writeHead(503).end()
		} finally {
			pendingCheckpoints--
		}
	})
	let child: ReturnType<typeof spawn> | undefined
	let exited: Promise<void> | undefined
	try {
		await new Promise<void>((resolve, reject) => {
			bridge.once('error', reject)
			bridge.listen(0, '127.0.0.1', resolve)
		})
		const checkpointPort = (bridge.address() as AddressInfo).port
		const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  v8Flags = ["--max-old-space-size=128"],
  services = [
    (name="runner", worker=(
      compatibilityDate="2026-11-27", globalOutbound="offline",
      modules=[(name="entry.js", esModule=embed "entry.js"), (name="script.js", esModule=embed "script.js")],
      bindings=[(name="CHECKPOINT",service="checkpoint"),(name="TOKEN",text="${token}")]
    )),
    (name="offline",network=(allow=[])),
    (name="checkpoint",external=(address="127.0.0.1:${checkpointPort}",http=()))
  ],
  sockets=[(name="http",address="127.0.0.1:0",http=(),service="runner")]
);`
		await Promise.all([
			writeFile(join(directory, 'attempt.capnp'), config, { mode: 0o600 }),
			writeFile(join(directory, 'entry.js'), entry, { mode: 0o600 }),
			writeFile(join(directory, 'script.js'), claim.source, { mode: 0o600 }),
		])
		controller.signal.throwIfAborted()
		const processChild = spawn(
			process.execPath,
			[host, workerdBinary, 'serve', 'attempt.capnp', '--control-fd=1'],
			{
				cwd: directory,
				env: { PATH: process.env.PATH, DEVFLOW_SCRIPT_ATTEMPT: '1' },
				detached: process.platform !== 'win32',
				stdio: ['pipe', 'pipe', 'pipe'],
			},
		)
		child = processChild
		// If the wrapper alone is killed, the isolated workerd must not keep running in its orphaned group.
		processChild.once('exit', (_code, signal) => {
			if (!signal) return
			interrupt()
			if (process.platform === 'win32' || !processChild.pid) return
			try {
				process.kill(-processChild.pid, 'SIGKILL')
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
					console.error('Could not stop script process group', error)
			}
		})
		// Keep the tail of compiler diagnostics. Never accumulate unbounded script logs.
		let diagnostic = ''
		processChild.stderr.setEncoding('utf8').on('data', (text: string) => {
			diagnostic = (diagnostic + text).slice(-2000)
		})
		exited = new Promise<void>((resolve) => processChild.once('close', () => resolve()))
		const lines = createInterface({ input: processChild.stdout })

		const startup = AbortSignal.any([AbortSignal.timeout(15_000), controller.signal])
		const port = await new Promise<number>((resolve, reject) => {
			const cancelled = () => reject(new Error('Worker script startup interrupted'))
			const cleanup = () => {
				startup.removeEventListener('abort', cancelled)
				lines.close()
			}
			startup.addEventListener('abort', cancelled, { once: true })
			processChild.once('error', reject)
			void exited?.then(() => {
				cleanup()
				reject(new Error(diagnostic || 'Worker script process exited during startup'))
			})
			lines.on('line', (line) => {
				try {
					const ready = JSON.parse(line)
					if (ready.event === 'listen' && ready.socket === 'http' && Number.isInteger(ready.port)) {
						cleanup()
						resolve(ready.port)
					}
				} catch {
					/* Only workerd control messages carry a listen address. */
				}
			})
			if (startup.aborted) cancelled()
		}).catch(async (error) => {
			// Workerd names the rejected JavaScript module in compiler diagnostics.
			if (!controller.signal.aborted && /(?:script\.js|entry\.js)/.test(diagnostic)) {
				await runtime.finishScript(workerId, claim.jobId, claim.lease, {
					error: String(error instanceof Error ? error.message : error).slice(-2000),
				})
			}
			return null
		})
		if (port === null) return
		await Promise.all(
			['attempt.capnp', 'entry.js', 'script.js'].map((name) => rm(join(directory, name), { force: true })),
		)
		// The isolated process receives the input and last committed state, never the supervisor's token.
		const response = await fetch('http://127.0.0.1:' + port + '/', {
			method: 'POST',
			headers: { authorization: token },
			signal: controller.signal,
			body: JSON.stringify({ input: claim.input, state: claim.state, version: claim.version }),
		})
		if (!response.ok || !response.body) throw new Error('Worker script process exited without an outcome')
		// A broken response stream leaves the lease recoverable. Only validate a fully read payload.
		const payload = await readLimited(response.body, bodyLimit).catch((error) => {
			interrupt()
			throw error
		})
		let outcome: { result: ScriptJson } | { error: string }
		try {
			outcome = outcomeBody(payload)
			if ('result' in outcome && Buffer.byteLength(JSON.stringify(outcome.result)) > 128 * 1024)
				outcome = { error: 'Script result exceeds 128 KiB' }
		} catch {
			outcome = { error: 'Script returned an invalid or oversized JSON result' }
		}
		controller.signal.throwIfAborted()
		await runtime.finishScript(workerId, claim.jobId, claim.lease, outcome)
	} catch (error) {
		if (idleExpired && !stop.aborted) {
			await runtime.finishScript(workerId, claim.jobId, claim.lease, {
				error: 'Script exceeded its time limit between checkpoints',
			})
		} else if (!controller.signal.aborted) throw error
	} finally {
		clearInterval(heartbeat)
		clearTimeout(idle)
		stop.removeEventListener('abort', interrupt)
		child?.stdin?.end()
		bridge.closeAllConnections()
		bridge.close()
		const escalation = setTimeout(() => {
			if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
			try {
				process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL')
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
					console.error('Could not kill script attempt', error)
			}
		}, 2000)
		try {
			await exited
		} finally {
			clearTimeout(escalation)
		}
		await rm(directory, { recursive: true, force: true })
	}
}
