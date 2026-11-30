import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'

import { onlineHosts } from '@devflow/db/tables/online-hosts'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { createTerminalAuthorizer, type TerminalAuthorizer } from '../src/terminals/authorize'
import { createElectricTestContext, createTestUser, type ElectricTestContext } from './fixtures'

/**
 * Who may open a task's terminal: someone who can edit the task and owns the host its session runs
 * on. The JWT validator is a stand-in: the token is the user id.
 */
describe('terminal authorization', () => {
	let ctx: ElectricTestContext
	let authorizer: TerminalAuthorizer

	beforeAll(async () => {
		ctx = await createElectricTestContext()
		authorizer = createTerminalAuthorizer({
			db: ctx.db as never,
			validateJWT: async (token) => ({ userId: token, organizationId: ctx.defaultOrganization.id }),
			validateDaemonToken: async () => null,
		})
	})

	afterAll(async () => {
		await ctx.shutdown()
	})

	/** A task owned by `owner` with one session on `owner`'s online host. */
	async function seedTaskOnHost(owner: string) {
		const organizationId = ctx.defaultOrganization.id
		const hostId = randomUUID()
		await ctx.seedOnlineHost({
			host_id: hostId,
			user_id: owner,
			organization_id: organizationId,
			host_name: 'terminal-host',
			last_seen: BigInt(Date.now()),
		})
		const task = await ctx.seedTask({
			name: 'Terminal task',
			resource_owner_user_id: owner,
			organization_id: organizationId,
			created_by: owner,
		})
		const session = await ctx.seedSession({
			resource_owner_user_id: owner,
			organization_id: organizationId,
			task_id: task.id,
			working_directory: tmpdir(),
			status: 'ready_for_input',
			host_id: hostId,
			created_by: owner,
		})
		return { task, session, hostId }
	}

	async function grant(taskId: string, owner: string, subject: string, permissionLevel: 'read' | 'comment' | 'edit') {
		await ctx.seedTaskUserAcl({
			task_id: taskId,
			subject_user_id: subject,
			organization_id: ctx.defaultOrganization.id,
			resource_owner_user_id: owner,
			permission_level: permissionLevel,
			granted_by: owner,
		})
	}

	test('accepts the task owner on their own host', async () => {
		const owner = createTestUser('terminal_owner').userId
		const { task, session, hostId } = await seedTaskOnHost(owner)
		await expect(
			authorizer.authorizeTerminal({ token: owner, taskId: task.id, sessionId: session.id }),
		).resolves.toEqual({ ok: true, userId: owner, hostId })
	})

	test('refuses a collaborator with comment access', async () => {
		const owner = createTestUser('terminal_comment_owner').userId
		const commenter = createTestUser('terminal_commenter').userId
		const { task, session } = await seedTaskOnHost(owner)
		await grant(task.id, owner, commenter, 'comment')
		await expect(
			authorizer.authorizeTerminal({ token: commenter, taskId: task.id, sessionId: session.id }),
		).resolves.toEqual({ ok: false, status: 403 })
	})

	test("refuses an editor whose task runs on another user's host", async () => {
		const owner = createTestUser('terminal_host_owner').userId
		const editor = createTestUser('terminal_editor').userId
		const { task, session } = await seedTaskOnHost(owner)
		await grant(task.id, owner, editor, 'edit')
		await expect(
			authorizer.authorizeTerminal({ token: editor, taskId: task.id, sessionId: session.id }),
		).resolves.toEqual({ ok: false, status: 403 })
	})

	test('refuses an offline host', async () => {
		const owner = createTestUser('terminal_offline_owner').userId
		const { task, session, hostId } = await seedTaskOnHost(owner)
		await ctx.db.update(onlineHosts).set({ status: 'offline' }).where(eq(onlineHosts.host_id, hostId))
		await expect(
			authorizer.authorizeTerminal({ token: owner, taskId: task.id, sessionId: session.id }),
		).resolves.toEqual({ ok: false, status: 403 })
	})

	test('refuses a session that belongs to another task, and an unknown session', async () => {
		const owner = createTestUser('terminal_mismatch_owner').userId
		const first = await seedTaskOnHost(owner)
		const second = await seedTaskOnHost(owner)
		await expect(
			authorizer.authorizeTerminal({ token: owner, taskId: first.task.id, sessionId: second.session.id }),
		).resolves.toEqual({ ok: false, status: 404 })
		await expect(
			authorizer.authorizeTerminal({ token: owner, taskId: first.task.id, sessionId: randomUUID() }),
		).resolves.toEqual({ ok: false, status: 404 })
	})

	test('refuses a missing token with 401', async () => {
		const owner = createTestUser('terminal_anonymous_owner').userId
		const { task, session } = await seedTaskOnHost(owner)
		await expect(
			authorizer.authorizeTerminal({ token: null, taskId: task.id, sessionId: session.id }),
		).resolves.toEqual({ ok: false, status: 401 })
	})
})
