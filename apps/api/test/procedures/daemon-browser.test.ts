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
import { nextEvent, quietFor, seedBrowserTask, uniqueHost, watched } from './browser-relay-helpers'

await requireExternalTestServices()

describe('daemon browser.publish and browser.commands', () => {
	let db: PostgresJsDatabase
	let cleanup: (() => Promise<void>) | undefined
	let runtime: AppRuntime
	let watch: typeof liveWatch
	let command: typeof liveCommand
	let publish: typeof livePublish
	let commands: typeof liveCommands
	let organizationId: string
	let otherOrganizationId: string
	const ownerId = 'daemon-browser-owner'
	const open: Array<AsyncIterator<unknown>> = []

	beforeAll(async () => {
		const testDb = await createTestDb('daemon_browser')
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
				{ name: 'Daemon browser', workos_organization_id: `org_${randomUUID()}` },
				{ name: 'Other daemon browser', workos_organization_id: `org_${randomUUID()}` },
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

	const asUser = (userId = ownerId) => ({
		context: createMockApiContext({
			auth: createMockApiAuth({ organizationId, userId }),
			services: { db, dbReadReplica: db, effectRuntime: runtime },
		}),
	})
	const asHost = (hostId: string, orgId = organizationId) => ({
		context: createMockDaemonContext({
			auth: createMockDaemonAuth({ organizationId: orgId, userId: ownerId, hostId }),
			services: { db, dbReadReplica: db, effectRuntime: runtime },
		}),
	})
	const watchTask = async (taskId: string) => {
		const iterator = (await call(watch, { taskId }, asUser())) as AsyncIterator<BrowserEvent>
		open.push(iterator)
		await nextEvent(iterator, 'first status')
		return iterator
	}

	it('fans published events out to every watcher of the task, in order', async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const first = await watchTask(taskId)
		const second = await watchTask(taskId)
		const events: BrowserEvent[] = [
			{ type: 'status', taskId, status: { state: 'starting' } },
			{ type: 'status', taskId, status: { state: 'running', url: 'about:blank' } },
			{ type: 'frame', taskId, jpegBase64: '/9j/AA==', width: 1280, height: 800, seq: 0 },
		]

		expect(await call(publish, { events }, asHost(hostId))).toEqual({})

		const received = events.map((event) =>
			event.type === 'status' ? { ...event, status: watched(event.status) } : event,
		)
		for (const watcher of [first, second]) {
			expect([await nextEvent(watcher), await nextEvent(watcher), await nextEvent(watcher)]).toEqual(received)
		}
	})

	it('does not send a task its neighbours events', async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const neighbour = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const watcher = await watchTask(taskId)
		const pending = watcher.next()

		await call(
			publish,
			{ events: [{ type: 'status', taskId: neighbour, status: { state: 'starting' } }] },
			asHost(hostId),
		)
		expect(await quietFor(pending)).toBe('quiet')
	})

	it('forgets the last status once the browser stops', async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		await call(publish, { events: [{ type: 'status', taskId, status: { state: 'running' } }] }, asHost(hostId))
		await call(publish, { events: [{ type: 'status', taskId, status: { state: 'stopped' } }] }, asHost(hostId))

		const iterator = (await call(watch, { taskId }, asUser())) as AsyncIterator<BrowserEvent>
		open.push(iterator)
		expect(await nextEvent(iterator)).toEqual({ type: 'status', taskId, status: watched({ state: 'stopped' }) })
	})

	it('keeps why a start failed as the last status', async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const failed = { state: 'stopped' as const, error: 'Start the agent in this task first.' }
		await call(publish, { events: [{ type: 'status', taskId, status: failed }] }, asHost(hostId))

		const iterator = (await call(watch, { taskId }, asUser())) as AsyncIterator<BrowserEvent>
		open.push(iterator)
		expect(await nextEvent(iterator)).toEqual({ type: 'status', taskId, status: watched(failed) })
	})

	it('refuses events for a task the host runs no session of, as not found', async () => {
		const ownHost = uniqueHost()
		const otherHost = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [ownHost] })
		const ownTask = await seedBrowserTask(db, { organizationId, ownerId, hosts: [otherHost] })
		const watcher = await watchTask(taskId)
		const pending = watcher.next()

		await expect(
			call(
				publish,
				{
					events: [
						{ type: 'status', taskId: ownTask, status: { state: 'starting' } },
						{ type: 'status', taskId, status: { state: 'running' } },
					],
				},
				asHost(otherHost),
			),
		).rejects.toMatchObject({ code: 'NOT_FOUND' })
		// Same host id, other organization: still not this task's host.
		await expect(
			call(
				publish,
				{ events: [{ type: 'status', taskId, status: { state: 'running' } }] },
				asHost(ownHost, otherOrganizationId),
			),
		).rejects.toMatchObject({ code: 'NOT_FOUND' })
		expect(await quietFor(pending)).toBe('quiet')
	})

	it('delivers commands only to the host they are for', async () => {
		const hostA = uniqueHost()
		const hostB = uniqueHost()
		const taskA = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostA] })
		const streamA = (await call(commands, {}, asHost(hostA))) as AsyncIterator<BrowserHostCommand>
		const streamB = (await call(commands, {}, asHost(hostB))) as AsyncIterator<BrowserHostCommand>
		open.push(streamA, streamB)
		const nextA = nextEvent(streamA, 'command for host A')
		const nextB = streamB.next()

		let delivered = false
		for (let attempt = 0; attempt < 50 && !delivered; attempt++) {
			delivered = (await call(command, { taskId: taskA, command: { type: 'stop' } }, asUser())).delivered
			if (!delivered) await new Promise((resolve) => setTimeout(resolve, 20))
		}

		expect(delivered).toBe(true)
		expect(await nextA).toEqual({ taskId: taskA, command: { type: 'stop' } })
		expect(await quietFor(nextB)).toBe('quiet')
	})

	it('stops delivering once the daemon closes its stream', async () => {
		const hostId = uniqueHost()
		const taskId = await seedBrowserTask(db, { organizationId, ownerId, hosts: [hostId] })
		const stream = (await call(commands, {}, asHost(hostId))) as AsyncIterator<BrowserHostCommand>
		const next = nextEvent(stream, 'command')
		let delivered = false
		for (let attempt = 0; attempt < 50 && !delivered; attempt++) {
			delivered = (await call(command, { taskId, command: { type: 'start' } }, asUser())).delivered
			if (!delivered) await new Promise((resolve) => setTimeout(resolve, 20))
		}
		await next

		await stream.return?.()
		expect((await call(command, { taskId, command: { type: 'start' } }, asUser())).delivered).toBe(false)
	})
})
