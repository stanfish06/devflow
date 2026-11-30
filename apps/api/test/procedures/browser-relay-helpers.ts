import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'

import { onlineHosts } from '@devflow/db/tables/online-hosts'
import { sessions } from '@devflow/db/tables/sessions'
import { taskUserAcl } from '@devflow/db/tables/task-user-acl'
import { tasks } from '@devflow/db/tables/tasks'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

const NEXT_TIMEOUT_MS = 2_000

/** The next event, or a failure naming what was awaited instead of a test that hangs. */
export async function nextEvent<T>(iterator: AsyncIterator<T>, what = 'event'): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const result = await Promise.race([
			iterator.next(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`No ${what} within ${NEXT_TIMEOUT_MS} ms`)), NEXT_TIMEOUT_MS)
			}),
		])
		if (result.done) throw new Error(`The stream ended before the ${what}`)
		return result.value
	} finally {
		clearTimeout(timer)
	}
}

/** Resolves to 'quiet' when nothing arrives within the window, else to what did. */
export async function quietFor<T>(pending: Promise<IteratorResult<T>>, ms = 150): Promise<'quiet' | T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			pending.then((result) => (result.done ? ('quiet' as const) : result.value)),
			new Promise<'quiet'>((resolve) => {
				timer = setTimeout(() => resolve('quiet'), ms)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

export async function seedBrowserTask(
	db: PostgresJsDatabase,
	input: {
		organizationId: string
		ownerId: string
		/** Sessions in creation order; the last one's host runs the browser. */
		hosts?: readonly string[]
		readers?: readonly string[]
	},
) {
	const [task] = await db
		.insert(tasks)
		.values({
			organization_id: input.organizationId,
			name: 'Browser task',
			resource_owner_user_id: input.ownerId,
			created_by: input.ownerId,
			default_working_directory: tmpdir(),
		})
		.returning({ id: tasks.id })
	if (!task) throw new Error('Could not seed the task')
	let createdAt = Date.now() - 60_000
	for (const hostId of input.hosts ?? []) {
		createdAt += 1_000
		await db.insert(sessions).values({
			organization_id: input.organizationId,
			resource_owner_user_id: input.ownerId,
			created_by: input.ownerId,
			host_id: hostId,
			title: `Session on ${hostId}`,
			working_directory: tmpdir(),
			coding_agent: 'claude',
			provider: 'anthropic',
			model: 'claude-sonnet-4-5',
			permissions_mode: 'default',
			status: 'ready_for_input',
			task_id: task.id,
			created_at: BigInt(createdAt),
		})
	}
	for (const reader of input.readers ?? []) {
		await db.insert(taskUserAcl).values({
			task_id: task.id,
			subject_user_id: reader,
			organization_id: input.organizationId,
			resource_owner_user_id: input.ownerId,
			permission_level: 'read',
			granted_by: input.ownerId,
		})
	}
	return task.id
}

export const uniqueHost = () => `host-${randomUUID()}`

/** Registers the host as its daemon's heartbeat does, last seen `ageMs` ago. */
export async function registerHost(
	db: PostgresJsDatabase,
	input: { hostId: string; organizationId: string; userId: string; ageMs?: number },
) {
	await db.insert(onlineHosts).values({
		host_id: input.hostId,
		user_id: input.userId,
		organization_id: input.organizationId,
		status: 'online',
		last_seen: BigInt(Date.now() - (input.ageMs ?? 0)),
	})
}

/** What a watcher gets for a status the daemon published: the status, and whether its host is online. */
export const watched = <S extends object>(status: S, hostOnline = false) => ({ ...status, hostOnline })
