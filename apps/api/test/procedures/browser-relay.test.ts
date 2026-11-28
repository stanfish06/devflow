import { randomUUID } from 'node:crypto'

import type { BrowserEvent, BrowserHostCommand } from '@devflow/api-contract/lib/browser'
import { organizations } from '@devflow/db/tables/organizations'
import { call } from '@orpc/server'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { AppRuntime } from '../../src/effects/app-runtime'
import { browserCommandProcedure as liveCommand } from '../../src/orpc/api/browser/command.effect'
import { watchBrowserProcedure as liveWatch } from '../../src/orpc/api/browser/watch.effect'
import { browserCommandsProcedure as liveCommands } from '../../src/orpc/daemon/browser/commands.effect'
import { publishBrowserEventsProcedure as livePublish } from '../../src/orpc/daemon/browser/publish.effect'
import { createMockApiAuth, createMockApiContext, createMockDaemonAuth, createMockDaemonContext } from '../mocks'
import { bindProcedureToRuntime, createRuntimeWithTestPostgresLayer } from '../utils/effect-procedure-test-runtime'
import { requireExternalTestServices } from '../utils/external-test-services'
import { createTestDb } from '../utils/test-db'
import { nextEvent, quietFor, registerHost, seedBrowserTask, uniqueHost, watched } from './browser-relay-helpers'

await requireExternalTestServices()

describe('browser.watch and browser.command', () => {
	let db: PostgresJsDatabase
	let cleanup: (() => Promise<void>) | undefined
	let runtime: AppRuntime
	let watch: typeof liveWatch
	let command: typeof liveCommand
	let publish: typeof livePublish
	let commands: typeof liveCommands
	let organizationId: string
	let otherOrganizationId: string
	const ownerId = 'browser-relay-owner'
	const readerId = 'browser-relay-reader'
	const strangerId = 'browser-relay-stranger'
	const open: Array<AsyncIterator<unknown>> = []

	beforeAll(async () => {
		const testDb = await createTestDb('browser_relay')
		db = testDb.db
		cleanup = testDb.cleanup
		runtime = createRuntimeWithTestPostgresLayer(db)
		watch = bindProcedureToRuntime(liveWatch, runtime)
		command = bindProcedureToRuntime(liveCommand, runtime)
		publish = bindProcedureToRuntime(livePublish, runtime)
		commands = bindProcedureToRuntime(liveCommands, runtime)
		const [org, other] = await db
			.insert(organizations)
			.values([
				{ name: 'Browser relay', workos_organization_id: `org_${randomUUID()}` },
				{ name: 'Other browser relay', workos_organization_id: `org_${randomUUID()}` },
			])
			.returning()
		if (!org || !other) throw new Error('Could not seed organizations')
		organizationId = org.id
		otherOrganizationId = other.id
	}, 60_000)

	afterAll(async () => {
		await Promise.all(open.map((iterator) => iterator.return?.()))
		try {
			await runtime?.dispose()
		} finally {
			await cleanup?.()
		}
	}, 30_000)

	const asUser = (userId: string, orgId = organizationId) => ({
		context: createMockApiContext({
			auth: createMockApiAuth({ organizationId: orgId, userId }),
			services: { db, dbReadReplica: db, effectRuntime: runtime },
		}),
	})
	const asHost = (hostId: string, orgId = organizationId) => ({
		context: createMockDaemonContext({
			auth: createMockDaemonAuth({ organizationId: orgId, userId: ownerId, hostId }),
			services: { db, dbReadReplica: db, effectRuntime: runtime },
		}),
	})

	const watchTask = async (taskId: string, userId = ownerId) => {
		const iterator = (await call(watch, { taskId }, asUser(userId))) as AsyncIterator<BrowserEvent>
		open.push(iterator)
		return iterator
	}
	const hostCommands = async (hostId: string, liveTaskIds?: string[]) => {
		const iterator = (await call(commands, { liveTaskIds }, asHost(hostId))) as AsyncIterator<BrowserHostCommand>
		open.push(iterator)
		return iterator
	}
	/** Sends until a subscribed daemon receives it: the host stream subscribes on its first pull. */
	const sendUntilDelivered = async (taskId: string, type: 'start' | 'stop') => {
		for (let attempt = 0; attempt < 50; attempt++) {
			const result = await call(command, { taskId, command: { type } }, asUser(ownerId))
			if (result.delivered) return
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
		throw new Error('No daemon received the command')
	}

	it('starts a watch with the stopped status when the browser has never run', async () => {
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [uniqueHost()] })
		const events = await watchTask(taskId)
		expect(await nextEvent(events, 'first status')).toEqual({
			type: 'status',
			taskId,
			status: { state: 'stopped', hostOnline: false },
		})
	})

	it('starts a watch with the last published status, then streams what the daemon publishes', async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const running = { state: 'running' as const, url: 'http://localhost:5173/', title: 'Vite App' }
		await call(publish, { events: [{ type: 'status', taskId, status: running }] }, asHost(hostId))

		const events = await watchTask(taskId)
		expect(await nextEvent(events, 'first status')).toEqual({ type: 'status', taskId, status: watched(running) })

		const frame = { type: 'frame' as const, taskId, jpegBase64: '/9j/AA==', width: 1280, height: 800, seq: 1 }
		await call(publish, { events: [frame] }, asHost(hostId))
		expect(await nextEvent(events, 'frame')).toEqual(frame)
	})

	it("says whether the task's host is online: the latest session's host, beating recently", async () => {
		const online = uniqueHost()
		const stale = uniqueHost()
		await registerHost(db, { hostId: online, organizationId, userId: ownerId })
		await registerHost(db, { hostId: stale, organizationId, userId: ownerId, ageMs: 5 * 60_000 })
		const first = async (hosts: string[]) => {
			const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts })
			const event = await nextEvent(await watchTask(taskId), 'first status')
			return event.type === 'status' ? event.status.hostOnline : undefined
		}
		expect(await first([online])).toBe(true)
		expect(await first([stale])).toBe(false)
		// The browser runs where the latest session ran, not where an older one did.
		expect(await first([online, stale])).toBe(false)
		expect(await first([stale, online])).toBe(true)
		expect(await first([])).toBe(false)
	})

	it("forgets a host's browsers when its daemon connects again without them", async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const liveTask = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const crashed = { state: 'crashed' as const, error: 'Chromium exited unexpectedly.' }
		const running = { state: 'running' as const, url: 'http://localhost:5173/' }
		await call(
			publish,
			{
				events: [
					{ type: 'status', taskId, status: crashed },
					{ type: 'status', taskId: liveTask, status: running },
				],
			},
			asHost(hostId),
		)
		const events = await watchTask(taskId)
		expect(await nextEvent(events, 'first status')).toEqual({ type: 'status', taskId, status: watched(crashed) })
		const liveEvents = await watchTask(liveTask)
		expect(await nextEvent(liveEvents, 'first status')).toEqual({
			type: 'status',
			taskId: liveTask,
			status: watched(running),
		})
		const liveNext = liveEvents.next()

		// The daemon restarted: it runs only the live task's browser now.
		await hostCommands(hostId, [liveTask])
		expect(await nextEvent(events, 'stopped')).toEqual({
			type: 'status',
			taskId,
			status: watched({ state: 'stopped' }),
		})
		expect(await quietFor(liveNext)).toBe('quiet')
		const late = await watchTask(taskId)
		expect(await nextEvent(late, 'first status')).toEqual({
			type: 'status',
			taskId,
			status: watched({ state: 'stopped' }),
		})
	})

	it('lets a reader watch, and hides the browser of a task the user cannot see', async () => {
		const taskId = await seedBrowserTask(db, {
			organizationId,
			ownerId,
			hosts: [uniqueHost()],
			readers: [readerId],
		})
		const events = await watchTask(taskId, readerId)
		expect((await nextEvent(events)).type).toBe('status')

		await expect(call(watch, { taskId }, asUser(strangerId))).rejects.toMatchObject({ code: 'NOT_FOUND' })
		await expect(call(watch, { taskId }, asUser(ownerId, otherOrganizationId))).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
	})

	it("routes a command to the host of the task's latest session", async () => {
		const olderHost = uniqueHost()
		const latestHost = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [olderHost, latestHost] })
		const older = await hostCommands(olderHost)
		const latest = await hostCommands(latestHost)
		const olderNext = older.next()

		const latestNext = nextEvent(latest, 'command')
		await sendUntilDelivered(taskId, 'start')
		expect(await latestNext).toEqual({ taskId, command: { type: 'start' } })
		expect(await quietFor(olderNext)).toBe('quiet')
	})

	it('reports an undelivered command when no daemon listens for the host', async () => {
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [uniqueHost()] })
		expect(await call(command, { taskId, command: { type: 'start' } }, asUser(ownerId))).toEqual({
			delivered: false,
		})
	})

	it('reports an undelivered command for a task without sessions', async () => {
		const taskId = await seedBrowserTask(db, { organizationId, ownerId })
		expect(await call(command, { taskId, command: { type: 'stop' } }, asUser(ownerId))).toEqual({
			delivered: false,
		})
	})

	it('refuses commands from users without edit access to the task', async () => {
		const taskId = await seedBrowserTask(db, {
			organizationId,
			ownerId,
			hosts: [uniqueHost()],
			readers: [readerId],
		})
		await expect(call(command, { taskId, command: { type: 'start' } }, asUser(readerId))).rejects.toMatchObject({
			code: 'FORBIDDEN',
		})
		await expect(call(command, { taskId, command: { type: 'start' } }, asUser(strangerId))).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
	})
})
