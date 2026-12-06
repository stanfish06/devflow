import { homedir } from 'node:os'
import { join } from 'node:path'

import { sessions } from '@devflow/db/tables/sessions'
import { tasks } from '@devflow/db/tables/tasks'
import { and, eq, gt, notInArray } from 'drizzle-orm'

import { db } from '../db/db'
import { requireEnvironment } from '../lib/environment'
import { recoverLostWorker } from './worker-control'
import { flushPendingWorkerJournals, setWorkerJournalRuntime } from './worker-journal'
import { reapScriptAttempts } from './worker-script-executor'
import { flushPendingWorkerScripts } from './worker-script-outbox'
import { createScriptDispatcher } from './worker-scripts'
import { resolveWorkerStateDirectory } from './worker-state-directory'
import { startWorkerRuntime } from './worker-supervisor-runtime'

const scanIntervalMs = 5_000
let healthyUntil = 0
let healthRuntime: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined

export function workerSupervisorHealthy() {
	return healthRuntime?.running === true && Date.now() < healthyUntil
}

export function startWorkerSupervisor() {
	let runtime: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined
	const scripts = createScriptDispatcher(db)
	void reapScriptAttempts().catch((error) => console.error('Worker script directory inspection failed', error))
	let stopped = false
	let timer: ReturnType<typeof setTimeout>
	let directory = process.env.DEVFLOW_WORKER_STATE_DIR

	async function scan() {
		try {
			if (!runtime?.running) {
				healthyUntil = 0
				directory ??= await resolveWorkerStateDirectory(
					join(process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'), 'workers'),
					requireEnvironment('DATABASE_URL'),
					process.env.DEVFLOW_API_PORT ?? process.env.PORT ?? '8700',
				)
				runtime = await startWorkerRuntime(
					directory,
					(id, policy, receipt) => recoverLostWorker(db, id, policy, receipt),
					scanIntervalMs,
					async (id) => {
						if (runtime?.running && !stopped) scripts.dispatch(id, runtime)
					},
				)
				healthRuntime = runtime
				setWorkerJournalRuntime(runtime)
			}
			await Promise.all([flushPendingWorkerScripts(db), flushPendingWorkerJournals(db)])
			let cursor: string | undefined
			let eligible = false
			let enrolled = false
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
				const current = runtime
				if (batch.length > 0) eligible = true
				for (let i = 0; i < batch.length && !stopped; i += 8) {
					// A single unavailable worker must not block enrollment of the other projects.
					const results = await Promise.allSettled(batch.slice(i, i + 8).map(({ id }) => current.enroll(id)))
					for (const result of results) {
						if (result.status === 'rejected') console.error('Worker enrollment failed', result.reason)
						else if (current.running) {
							enrolled = true
							healthyUntil = Date.now() + 3 * scanIntervalMs
						}
					}
				}
				cursor = batch.length === 100 ? batch.at(-1)?.id : undefined
			} while (cursor && !stopped)
			healthyUntil = runtime.running && (!eligible || enrolled) ? Date.now() + 3 * scanIntervalMs : 0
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
		healthRuntime = undefined
		healthyUntil = 0
	}
}
