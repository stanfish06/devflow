import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { sessions } from '@devflow/db/tables/sessions'
import { tasks } from '@devflow/db/tables/tasks'
import { and, eq, gt, notInArray } from 'drizzle-orm'

import { db } from '../db/db'
import { requireEnvironment } from '../lib/environment'
import { recoverLostWorker } from './worker-control'
import { setWorkerJournalRuntime } from './worker-journal'
import { reapScriptAttempts } from './worker-script-executor'
import { flushPendingWorkerScripts } from './worker-script-outbox'
import { createScriptDispatcher } from './worker-scripts'
import { startWorkerRuntime } from './worker-supervisor-runtime'

const scanIntervalMs = 5_000
let healthyUntil = 0

export function workerSupervisorHealthy() {
	return Date.now() < healthyUntil
}

export function startWorkerSupervisor() {
	let runtime: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined
	const scripts = createScriptDispatcher(db)
	void reapScriptAttempts().catch((error) => console.error('Worker script directory inspection failed', error))
	let stopped = false
	let timer: ReturnType<typeof setTimeout>
	// Keep the same alarms across credential rotation; separate local API stacks may listen on different ports.
	const database = new URL(requireEnvironment('DATABASE_URL'))
	database.password = ''
	const instance = createHash('sha256')
		.update(JSON.stringify([database.href, process.env.DEVFLOW_API_PORT ?? process.env.PORT ?? '8700']))
		.digest('hex')
		.slice(0, 24)
	const directory =
		process.env.DEVFLOW_WORKER_STATE_DIR ??
		join(process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'), 'workers', instance)

	async function scan() {
		try {
			if (!runtime?.running) {
				runtime = await startWorkerRuntime(
					directory,
					(id, policy) => recoverLostWorker(db, id, policy),
					scanIntervalMs,
					async (id) => {
						if (runtime?.running && !stopped) scripts.dispatch(id, runtime)
					},
				)
				setWorkerJournalRuntime(runtime)
			}
			await flushPendingWorkerScripts(db)
			let cursor: string | undefined
			// Keyset pagination bounds query size and allows later-created workers to join on the next scan.
			do {
				const batch: { id: string }[] = await db
					.select({ id: tasks.id })
					.from(tasks)
					.innerJoin(sessions, eq(tasks.worker_session_id, sessions.id))
					.where(
						and(
							eq(tasks.worker_state, 'running'),
							eq(tasks.archived, false),
							eq(sessions.archived, false),
							notInArray(sessions.status, ['draft', 'ready_for_input', 'interrupted', 'failed']),
							cursor ? gt(tasks.id, cursor) : undefined,
						),
					)
					.orderBy(tasks.id)
					.limit(100)
				for (const { id } of batch) {
					if (stopped) return
					await runtime.enroll(id)
				}
				cursor = batch.length === 100 ? batch.at(-1)?.id : undefined
			} while (cursor && !stopped)
			healthyUntil = Date.now() + 3 * scanIntervalMs
		} catch (error) {
			healthyUntil = 0
			console.error('Worker supervisor unavailable', error)
		}
	}
	let scanning: Promise<void>
	function schedule() {
		scanning = scan().finally(() => {
			if (!stopped) timer = setTimeout(schedule, scanIntervalMs)
		})
	}
	schedule()
	return async () => {
		stopped = true
		clearTimeout(timer)
		await scanning
		await scripts.stop()
		setWorkerJournalRuntime(undefined)
		await runtime?.stop()
		healthyUntil = 0
	}
}
