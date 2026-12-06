import { expect, type Locator, type Page } from '@playwright/test'
import type { Client } from 'pg'

import { chooseModel, startTask } from './helpers'
import { connectToStack } from './stack-database'
import { nativeFixture, type ClaudeFixtureModel, type FixtureModel } from './worker-native-fixture'

function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {}
}

export type BoardWorker = {
	client: Client
	fixture: Awaited<ReturnType<typeof nativeFixture>>
	projectId: string
	taskId: string
	sessionId: string
	card: Locator
	crash: () => Promise<number>
	restart: () => void
	progress: (message: string) => void
}

export async function withProjectWorker(
	page: Page,
	launch: 'draft' | 'direct' | 'claude-task',
	verify: (worker: BoardWorker) => Promise<void>,
	model?: FixtureModel | ClaudeFixtureModel,
) {
	const ordinaryTask = launch === 'claude-task'
	if (ordinaryTask !== Boolean(model && 'anthropicPort' in model))
		throw new Error('Claude tasks require the local Anthropic fixture')
	page.setDefaultTimeout(15_000)
	const { config, client } = await connectToStack()
	const cleanup: Array<() => Promise<unknown> | void> = [() => client.end()]
	let failure: { error: unknown } | undefined
	try {
		const fixture = await nativeFixture(config, model)
		cleanup.push(() => fixture.close())
		const project = 'Journal ' + fixture.hostId.slice(0, 8)
		const {
			rows: [row],
		} = await client.query<{ id: string }>('SELECT uuidv7() AS id')
		if (!row) throw new Error('Could not allocate fixture project')
		const projectId = row.id
		const launchErrors: string[] = []
		const pageErrors: string[] = []
		const scope: { taskId?: string; sessionId?: string } = {}
		page.on('pageerror', (e) => pageErrors.push(e.message))
		const fixtureTask = async (id: string) => {
			if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || (scope.taskId && scope.taskId !== id))
				return false
			const existing = await client.query('SELECT project_id FROM tasks WHERE id=$1', [id])
			return existing.rowCount === 0 || existing.rows[0]?.project_id === projectId
		}
		const localAccount = async (pick: unknown) => {
			if (pick === null) return true
			if (pick !== undefined) return false
			const defaults = await client.query(
				'SELECT EXISTS(SELECT 1 FROM user_settings WHERE organization_id=$1 AND user_id=$2 AND default_github_account_id IS NOT NULL) OR EXISTS(SELECT 1 FROM project_user_settings WHERE organization_id=$1 AND user_id=$2 AND project_id=$3 AND github_account_id IS NOT NULL) AS assigned',
				[config.organizationId, config.userId, projectId],
			)
			return defaults.rows[0]?.assigned === false
		}
		await page.route(/\/rpc\/api\/v1\/(tasks|sessions)\//, async (route) => {
			const path = new URL(route.request().url()).pathname.split('/rpc/api/v1/')[1]
			const block = (reason: string) => {
				const message = 'Blocked fixture request to ' + path + ' (' + reason + ')'
				launchErrors.push(message)
				console.error(message)
				return route.abort()
			}
			let input: Record<string, unknown>
			try {
				input = fields(route.request().postDataJSON() as unknown)
			} catch {
				return block('invalid JSON')
			}
			if (
				[
					'ticketProvider',
					'ticketId',
					'ticketUrl',
					'githubConnectionId',
					'ticketRepositoryId',
					'ticketRepositoryFullName',
				].some((key) => input[key] != null)
			)
				return block('external ticket')
			let allowed = false
			switch (path) {
				case 'tasks/list':
				case 'sessions/list':
				case 'sessions/events/list':
					allowed = true
					break
				case 'tasks/saveDraft': {
					const draft = fields(input.draftLaunch)
					const settings = fields(draft.settings)
					const id = typeof input.id === 'string' ? input.id : ''
					allowed =
						launch === 'draft' &&
						input.durableWorker === true &&
						fields(draft.target).projectId === projectId &&
						draft.hostId === fixture.hostId &&
						settings.agent === 'codelayer' &&
						settings.permissionsMode === 'bypass' &&
						draft.prompt === fixture.prompt &&
						(await fixtureTask(id)) &&
						(await localAccount(draft.githubAccountId))
					if (allowed) scope.taskId = id
					break
				}
				case 'tasks/v2/create': {
					const first = fields(input.firstSession)
					const repository =
						Array.isArray(input.repositories) && input.repositories.length === 1
							? fields(input.repositories[0])
							: {}
					const taskId = typeof input.taskId === 'string' ? input.taskId : ''
					const sessionId = typeof first.id === 'string' ? first.id : ''
					allowed =
						input.projectId === projectId &&
						(ordinaryTask ? input.durableWorker === undefined : input.durableWorker === true) &&
						input.workspaceId === taskId &&
						repository.repositoryIdentity === fixture.identity &&
						repository.remoteUrl === fixture.remote &&
						repository.autoPushBranch === false &&
						first.hostId === fixture.hostId &&
						sessionId !== '' &&
						sessionId === input.sessionId &&
						first.codingAgent === (ordinaryTask ? 'claude' : 'codelayer') &&
						first.provider === (ordinaryTask ? 'anthropic' : 'codex') &&
						first.permissionsMode === 'bypass' &&
						(ordinaryTask
							? first.intent === 'implementation'
							: first.intent === 'unknown' &&
								typeof first.title === 'string' &&
								first.title.length > 0) &&
						typeof first.text === 'string' &&
						first.text.includes(fixture.prompt) &&
						(await fixtureTask(taskId)) &&
						(await localAccount(input.githubAccountId))
					if (allowed) {
						scope.taskId = taskId
						scope.sessionId = sessionId
						// A null session title queues hosted metadata generation on the shared API.
						if (ordinaryTask)
							return route.continue({
								postData: JSON.stringify({
									...input,
									firstSession: { ...first, title: fixture.prompt },
								}),
							})
					}
					break
				}
				case 'tasks/controlWorker':
					allowed = !!scope.taskId && input.taskId === scope.taskId
					break
				case 'sessions/v2/continue':
					allowed = !!scope.sessionId && input.sessionId === scope.sessionId
					break
			}
			if (allowed) await route.continue()
			else await block('unexpected operation, target or payload')
		})
		await page.route('**/rpc/api/v1/ai/**', (route) => route.abort())
		// Each cleanup runs even if an earlier one fails, including when setup itself fails.
		cleanup.push(() => client.query('DELETE FROM online_hosts WHERE host_id=$1', [fixture.hostId]))
		cleanup.push(() =>
			client.query('DELETE FROM repository_locations_for_user_for_host WHERE host_id=$1', [fixture.hostId]),
		)
		cleanup.push(() => client.query('DELETE FROM sessions WHERE host_id=$1', [fixture.hostId]))
		cleanup.push(() => client.query('DELETE FROM project WHERE id=$1', [projectId]))
		let daemon = fixture.startDaemon()
		cleanup.push(() => daemon.crash())
		let milestone = 'waiting for the isolated fixture host'
		console.log('Worker fixture:', fixture.run)
		const heartbeat = setInterval(() => console.log('Worker fixture:', milestone), 10_000)
		cleanup.push(() => clearInterval(heartbeat))
		await expect
			.poll(
				async () => {
					if (daemon.daemon.exitCode !== null || daemon.daemon.signalCode !== null)
						throw new Error('Fixture host exited. See ' + fixture.run + '/daemon.log')
					return (
						await client.query("SELECT 1 FROM online_hosts WHERE host_id=$1 AND status='online'", [
							fixture.hostId,
						])
					).rowCount
				},
				{ timeout: 30_000 },
			)
			.toBe(1)
		const repo = {
			remoteUrl: fixture.remote,
			repositoryIdentity: fixture.identity,
			defaultBranch: 'main',
			default: true,
			autoPushBranch: false,
			copyGlobs: [],
		}
		await client.query(
			"INSERT INTO project(id,name,sandbox,created_by,resource_owner_user_id,organization_id,repositories) VALUES ($1,$2,'none',$3,$3,$4,$5)",
			[projectId, project, config.userId, config.organizationId, JSON.stringify([repo])],
		)
		await client.query(
			"INSERT INTO repository_locations_for_user_for_host(organization_id,user_id,host_id,repository_identity,source_kind,source_path) VALUES ($1,$2,$3,$4,'filesystem',$5)",
			[config.organizationId, config.userId, fixture.hostId, fixture.identity, fixture.repository],
		)
		milestone = 'launching the project worker from the board'
		await page.goto('/board')
		await page.getByRole('button', { name: /^Working host:/ }).click()
		await page.getByRole('button', { name: /^All hosts/ }).click()
		await page.getByRole('button', { name: project, exact: true }).hover()
		await page.getByRole('button', { name: 'More for ' + project }).click()
		await page
			.getByRole('dialog', { name: 'Options' })
			.getByRole('button', { name: ordinaryTask ? 'New task in project' : 'New worker', exact: true })
			.click()
		await expect(page).toHaveURL(ordinaryTask ? new RegExp('project=' + projectId) : /worker=true/)
		// Both local daemons report the same physical hostname. Use the composer's host deep link.
		const url = new URL(page.url())
		url.searchParams.set('host', fixture.hostId)
		await page.goto(url.href)
		if (!ordinaryTask) await chooseModel(page, /^GPT[- ]?\d/i)
		const accounts = await client.query(
			'SELECT EXISTS(SELECT 1 FROM github_accounts WHERE organization_id=$1 AND user_id=$2) AS available',
			[config.organizationId, config.userId],
		)
		if (accounts.rows[0]?.available) {
			await page.getByRole('button', { name: /^GitHub account:/ }).click()
			await page.getByRole('button', { name: /Host's own gh login/i }).click()
		}
		if (!ordinaryTask) await page.getByRole('textbox', { name: 'Message the agent' }).fill(fixture.prompt)
		if (launch === 'draft') {
			await page.getByRole('button', { name: 'More ways to start' }).click()
			await page.getByRole('button', { name: /Save as draft/ }).click()
			await expect(page).toHaveURL(/\/board/)
			const draft = page.locator('[data-task-id]').filter({ hasText: fixture.prompt })
			await expect(draft.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'draft')
			await draft.hover()
			await draft.getByRole('button', { name: /^Start / }).click()
		} else if (ordinaryTask) {
			await startTask(page, {
				prompt: fixture.prompt,
				size: 'Small',
				model: /^Haiku/,
				permission: 'Bypass permissions',
			})
			await page.goto('/board')
		} else {
			await page.getByRole('button', { name: 'Start worker', exact: true }).click()
		}
		expect(launchErrors).toEqual([])
		await expect(page).toHaveURL(/\/board/, { timeout: 15_000 })
		const { taskId, sessionId } = scope
		if (!taskId || !sessionId)
			throw new Error('No project task and session IDs were captured during fixture launch')
		const card = page.locator(`[data-task-id="${taskId}"]`)
		await expect(card).toBeVisible()
		if (ordinaryTask) await expect(card.locator('[data-worker-state]')).toHaveCount(0)
		else await expect(card.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'running')
		const {
			rows: [session],
		} = await client.query<{ host_id: string; worker_session_id: string | null }>(
			'SELECT s.host_id,t.worker_session_id FROM sessions s JOIN tasks t ON t.id=s.task_id WHERE t.id=$1 AND s.id=$2',
			[taskId, sessionId],
		)
		if (!session) throw new Error('The captured session does not belong to the launched project task')
		expect(session.host_id).toBe(fixture.hostId)
		expect(session.worker_session_id).toBe(ordinaryTask ? null : sessionId)
		await verify({
			client,
			fixture,
			projectId,
			taskId,
			sessionId,
			card,
			crash: async () => {
				const { pid, exitCode, signalCode } = daemon.daemon
				expect(pid).toBeGreaterThan(0)
				expect(exitCode).toBeNull()
				expect(signalCode).toBeNull()
				await daemon.crash()
				expect(daemon.daemon.signalCode).toBe('SIGKILL')
				return pid!
			},
			restart: () => {
				daemon = fixture.startDaemon()
			},
			progress: (message) => {
				milestone = message
			},
		})
		expect(launchErrors).toEqual([])
		expect(pageErrors).toEqual([])
	} catch (error) {
		failure = { error }
	}
	const errors: unknown[] = []
	for (const release of cleanup.reverse()) {
		try {
			await release()
		} catch (error) {
			errors.push(error)
		}
	}
	if (errors.length) {
		const cleanupError = new AggregateError(errors, 'Worker fixture cleanup failed')
		if (!failure) throw cleanupError
		console.error(cleanupError)
	}
	if (failure) throw failure.error
}
