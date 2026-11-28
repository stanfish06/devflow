import { onlineHosts } from '@devflow/db/tables/online-hosts'
import { sessions } from '@devflow/db/tables/sessions'
import { and, desc, eq, gt } from 'drizzle-orm'
import { Clock, Effect } from 'effect'

import { PostgresDb } from '../effects/services/postgres/postgres-db.service'

/**
 * Tasks have no host. A task's browser runs on the host of its most recent session, so that is
 * where a user's command goes; a host with no session of the task never sees its commands.
 */
export const taskBrowserHost = Effect.fn('browser.task_host')(function* (input: {
	readonly taskId: string
	readonly organizationId: string
}) {
	const postgres = yield* PostgresDb
	const [latest] = yield* postgres.query(
		postgres.client
			.select({ hostId: sessions.host_id })
			.from(sessions)
			.where(and(eq(sessions.task_id, input.taskId), eq(sessions.organization_id, input.organizationId)))
			.orderBy(desc(sessions.created_at))
			.limit(1),
	)
	return latest?.hostId ?? null
})

const HOST_TASK_CACHE_MS = 60_000
const hostTasks = new Map<string, number>()

/**
 * Whether a host runs a session of the task, which is what lets it publish the task's browser. A
 * daemon publishes several times a second while a page changes, so a yes is remembered briefly.
 */
export const hostRunsTask = Effect.fn('browser.host_runs_task')(function* (input: {
	readonly taskId: string
	readonly hostId: string
	readonly organizationId: string
}) {
	const key = `${input.organizationId}:${input.hostId}:${input.taskId}`
	const now = yield* Clock.currentTimeMillis
	const until = hostTasks.get(key)
	if (until !== undefined && until > now) return true
	const postgres = yield* PostgresDb
	const [session] = yield* postgres.query(
		postgres.client
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.task_id, input.taskId),
					eq(sessions.host_id, input.hostId),
					eq(sessions.organization_id, input.organizationId),
				),
			)
			.limit(1),
	)
	if (session === undefined) return false
	if (hostTasks.size > 10_000) hostTasks.clear()
	hostTasks.set(key, now + HOST_TASK_CACHE_MS)
	return true
})

/** A host whose last heartbeat is older than this reads as offline; daemons beat every 15 s, as the web assumes. */
export const BROWSER_HOST_STALE_AFTER_MS = 30_000

/**
 * Whether the daemon that runs the task's browser is online: the host of the task's latest
 * session is marked online and has beaten recently. A task without sessions has no such host.
 */
export const taskHostOnline = Effect.fn('browser.task_host_online')(function* (input: {
	readonly taskId: string
	readonly organizationId: string
}) {
	const hostId = yield* taskBrowserHost(input)
	if (hostId === null) return false
	const postgres = yield* PostgresDb
	const freshSince = BigInt((yield* Clock.currentTimeMillis) - BROWSER_HOST_STALE_AFTER_MS)
	const [host] = yield* postgres.query(
		postgres.client
			.select({ hostId: onlineHosts.host_id })
			.from(onlineHosts)
			.where(
				and(
					eq(onlineHosts.host_id, hostId),
					eq(onlineHosts.organization_id, input.organizationId),
					eq(onlineHosts.status, 'online'),
					gt(onlineHosts.last_seen, freshSince),
				),
			)
			.limit(1),
	)
	return host !== undefined
})
