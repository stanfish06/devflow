import { expect, type Locator, type Page } from '@playwright/test'
import type { Client } from 'pg'

import { chooseModel } from './helpers'
import { connectToStack } from './stack-database'
import { nativeFixture, type FixtureModel } from './worker-native-fixture'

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
	launch: 'draft' | 'direct',
	verify: (worker: BoardWorker) => Promise<void>,
	model?: FixtureModel,
) {
	page.setDefaultTimeout(15_000)
	const { config, client } = await connectToStack()
	const fixture = await nativeFixture(config.userId, config.organizationId, model)
	const project = 'Journal ' + fixture.hostId.slice(0, 8)
	const {
		rows: [row],
	} = await client.query<{ id: string }>('SELECT uuidv7() AS id')
	const projectId = row!.id
	const launchErrors: string[] = []
	const pageErrors: string[] = []
	page.on('pageerror', (e) => pageErrors.push(e.message))
	// A host or agent selection regression must fail before dispatching to another machine.
	await page.route('**/rpc/api/v1/tasks/v2/create', async (route) => {
		const launch = route.request().postDataJSON()
		if (
			launch.projectId === projectId &&
			launch.firstSession.hostId === fixture.hostId &&
			launch.firstSession.codingAgent === 'codelayer' &&
			launch.firstSession.provider === 'codex' &&
			launch.firstSession.intent === 'unknown' &&
			launch.firstSession.title
		)
			await route.continue()
		else {
			launchErrors.push('Unexpected project, host, agent, or classification')
			await route.abort()
		}
	})
	await page.route('**/rpc/api/v1/ai/**', (route) => route.abort())
	let daemon = fixture.startDaemon()
	let milestone = 'waiting for the isolated fixture host'
	console.log('Worker fixture:', fixture.run)
	const heartbeat = setInterval(() => console.log('Worker fixture:', milestone), 10_000)
	try {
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
			.getByRole('button', { name: 'New worker', exact: true })
			.click()
		await expect(page).toHaveURL(/worker=true/)
		// Both local daemons report the same physical hostname. Use the composer's host deep link.
		const url = new URL(page.url())
		url.searchParams.set('host', fixture.hostId)
		await page.goto(url.href)
		await chooseModel(page, /^GPT[- ]?\d/i)
		await page.getByRole('textbox', { name: 'Message the agent' }).fill(fixture.prompt)
		if (launch === 'draft') {
			await page.getByRole('button', { name: 'More ways to start' }).click()
			await page.getByRole('button', { name: /Save as draft/ }).click()
			await expect(page).toHaveURL(/\/board/)
			const draft = page.locator('[data-task-id]').filter({ hasText: fixture.prompt })
			await expect(draft.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'draft')
			await draft.hover()
			await draft.getByRole('button', { name: /^Start / }).click()
		} else {
			await page.getByRole('button', { name: 'Start worker', exact: true }).click()
		}
		expect(launchErrors).toEqual([])
		await expect(page).toHaveURL(/\/board/, { timeout: 15_000 })
		const card = page.locator('[data-task-id]').filter({ hasText: project }).filter({ hasText: fixture.prompt })
		await expect(card.locator('[data-worker-state]')).toContainText(/running/i)
		const taskId = await card.getAttribute('data-task-id')
		const {
			rows: [session],
		} = await client.query<{ id: string; host_id: string }>(
			'SELECT s.id,s.host_id FROM sessions s JOIN tasks t ON t.worker_session_id=s.id WHERE t.id=$1',
			[taskId],
		)
		expect(session!.host_id).toBe(fixture.hostId)
		await verify({
			client,
			fixture,
			projectId,
			taskId: taskId!,
			sessionId: session!.id,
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
	} finally {
		clearInterval(heartbeat)
		await daemon.crash()
		fixture.close()
		await client.query('DELETE FROM project WHERE id=$1', [projectId])
		await client.query('DELETE FROM sessions WHERE host_id=$1', [fixture.hostId])
		await client.query('DELETE FROM repository_locations_for_user_for_host WHERE host_id=$1', [fixture.hostId])
		await client.query('DELETE FROM online_hosts WHERE host_id=$1', [fixture.hostId])
		await client.end()
	}
}
