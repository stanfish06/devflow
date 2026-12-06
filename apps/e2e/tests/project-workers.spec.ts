import { randomUUID } from 'node:crypto'

import { expect, test } from '@playwright/test'

import { connectToStack } from './stack-database'

// Only the fixture host may receive this session. It has no daemon or model credentials.
// Its SQL reports stand in for daemon telemetry; all operator actions go through the board and API.
test('a project worker keeps its project, prompt and session across board controls', async ({ page }, testInfo) => {
	test.setTimeout(90_000)
	const { config, client } = await connectToStack()
	const {
		rows: [generated],
	} = await client.query<{ id: string }>('SELECT uuidv7() AS id')
	const projectId = generated!.id
	const hostId = randomUUID()
	const suffix = projectId.slice(-8)
	const project = 'Worker test ' + suffix
	const host = 'Worker fixture ' + suffix
	const prompt = 'Update PR #42 with the fix for issue #18'
	const repo = {
		remoteUrl: 'git@devflow.test:worker.git',
		repositoryIdentity: 'devflow.test/worker',
		defaultBranch: 'main',
		default: true,
		autoPushBranch: false,
		copyGlobs: [],
	}
	const errors: string[] = []
	page.on('pageerror', (error) => errors.push(error.message))
	// A broken host selection must fail this local test before a real project agent can launch.
	await page.route('**/rpc/api/v1/tasks/v2/create', async (route) => {
		const launch = route.request().postDataJSON()
		if (
			launch.firstSession.hostId === hostId &&
			launch.projectId === projectId &&
			launch.firstSession.intent === 'unknown' &&
			launch.firstSession.title
		) {
			await route.continue()
		} else {
			errors.push('Unexpected worker launch target or model-based classification')
			await route.abort()
		}
	})
	await page.route('**/rpc/api/v1/ai/**', (route) => route.abort())
	await page.addInitScript(() => {
		const observer = new PerformanceObserver((entries) => {
			for (const item of entries.getEntries())
				performance.measure('worker test long task', { start: item.startTime, duration: item.duration })
		})
		observer.observe({ type: 'longtask', buffered: true })
	})
	try {
		await client.query('INSERT INTO online_hosts(host_id,user_id,host_name,organization_id) VALUES ($1,$2,$3,$4)', [
			hostId,
			config.userId,
			host,
			config.organizationId,
		])
		await client.query(
			'INSERT INTO project(id,name,created_by,resource_owner_user_id,organization_id,repositories) VALUES ($1,$2,$3,$3,$4,$5)',
			[projectId, project, config.userId, config.organizationId, JSON.stringify([repo])],
		)
		await page.goto('/board')
		await expect(page).toHaveTitle(/devflow/i)
		await page.getByRole('button', { name: project, exact: true }).hover()
		await page.getByRole('button', { name: 'More for ' + project }).click()
		await page
			.getByRole('dialog', { name: 'Options' })
			.getByRole('button', { name: 'New worker', exact: true })
			.click()
		await page.getByRole('button', { name: /^Host:/ }).click()
		await page.getByRole('button', { name: new RegExp(host) }).click()
		await page.getByRole('textbox', { name: 'Message the agent' }).fill(prompt)
		await page.getByRole('button', { name: 'More ways to start' }).click()
		await page.getByRole('button', { name: /Save as draft/ }).click()
		await expect(page).toHaveURL(/\/board/)
		const card = page.locator('[data-task-id]').filter({ hasText: project }).filter({ hasText: prompt })
		await expect(card.locator('[data-worker-state]')).toContainText(/draft/i)
		const taskId = await card.getAttribute('data-task-id')
		const {
			rows: [draft],
		} = await client.query('SELECT draft_launch FROM tasks WHERE id=$1', [taskId])
		expect(draft.draft_launch.hostId).toBe(hostId)
		expect(draft.draft_launch.target.projectId).toBe(projectId)
		await card.hover()
		await card.getByRole('button', { name: /^Start / }).click()
		await expect(card.locator('[data-worker-state]')).toContainText(/running/i)
		const {
			rows: [session],
		} = await client.query(
			'SELECT s.id,s.host_id,s.prompt FROM tasks t JOIN sessions s ON t.worker_session_id=s.id WHERE t.id=$1',
			[taskId],
		)
		expect(session.host_id).toBe(hostId)
		expect(session.prompt).toContain(prompt)
		const threadId = randomUUID()
		await client.query("UPDATE sessions SET coding_agent_session_id=$2,status='lost' WHERE id=$1", [
			session.id,
			threadId,
		])
		// workerd must notice the lost session and ask the host to resume its native thread.
		await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'resuming')
		await client.query("UPDATE sessions SET status='running' WHERE id=$1", [session.id])
		const action = async (name: string) => {
			await card.hover()
			await card.getByRole('button', { name: /Worker actions/ }).click()
			await page.getByText(name, { exact: true }).last().click()
		}
		await action('Pause worker')
		await expect(card.locator('[data-worker-state]')).toContainText(/paused/i)
		await client.query("UPDATE sessions SET status='interrupted' WHERE id=$1 AND status='interrupt_requested'", [
			session.id,
		])
		await expect(card.locator('[data-worker-agent]')).toContainText(/interrupted/i)
		await page.reload()
		await expect(card.locator('[data-worker-state]')).toContainText(/paused/i)
		await action('Resume worker')
		await expect(card.locator('[data-worker-state]')).toContainText(/running/i)
		const {
			rows: [resumed],
		} = await client.query(
			'SELECT coding_agent_session_id,prompt,worker_run_id,worker_recovery_run_id FROM sessions WHERE id=$1',
			[session.id],
		)
		expect(resumed.coding_agent_session_id).toBe(threadId)
		expect(resumed.prompt).toBe(session.prompt)
		expect(resumed.worker_run_id).toBeTruthy()
		expect(resumed.worker_recovery_run_id).toBe(resumed.worker_run_id)
		await client.query("UPDATE sessions SET status='running' WHERE id=$1", [session.id])
		await expect(card.locator('[data-worker-agent]')).toContainText(/running/i)
		await testInfo.attach('running-worker', { body: await card.screenshot(), contentType: 'image/png' })
		expect(
			await page.evaluate(() =>
				Math.max(0, ...performance.getEntriesByName('worker test long task').map((entry) => entry.duration)),
			),
		).toBeLessThanOrEqual(500)
		page.once('dialog', (dialog) => dialog.accept())
		await action('Kill worker')
		await expect(card.locator('[data-worker-state]')).toContainText(/killed/i)
		await page.reload()
		await expect(card.locator('[data-worker-state]')).toContainText(/killed/i)
		await client.query("UPDATE sessions SET status='interrupted' WHERE id=$1 AND status='interrupt_requested'", [
			session.id,
		])
		await expect(card.locator('[data-worker-agent]')).toContainText(/interrupted/i)
		await page.setViewportSize({ width: 390, height: 844 })
		const closeSidebar = page
			.getByRole('complementary', { name: 'Projects and tasks' })
			.getByRole('button', { name: 'Close sidebar' })
		if (await closeSidebar.isVisible()) await closeSidebar.click()
		await page.getByRole('radio', { name: 'List' }).click()
		const listRow = page.getByRole('button', { name: new RegExp(prompt + '.*Worker killed') })
		await expect(listRow).toBeVisible()
		await testInfo.attach('mobile-worker-list', { body: await listRow.screenshot(), contentType: 'image/png' })
		await page.getByRole('button', { name: 'New worker', exact: true }).click()
		await page.getByRole('button', { name: /^Project:/ }).click()
		await page
			.getByRole('dialog', { name: 'Options' })
			.getByRole('button', { name: new RegExp(project) })
			.click()
		await page.getByRole('button', { name: /^Host:/ }).click()
		await page
			.getByRole('dialog', { name: 'Options' })
			.getByRole('button', { name: new RegExp(host) })
			.click()
		const directPrompt = 'Resolve issue #27'
		await page.getByRole('textbox', { name: 'Message the agent' }).fill(directPrompt)
		await testInfo.attach('worker-composer', { body: await page.screenshot(), contentType: 'image/png' })
		await page.getByRole('button', { name: 'Start worker', exact: true }).click()
		await expect(page).toHaveURL(/\/board/)
		const started = page.getByRole('button', { name: new RegExp(directPrompt + '.*Worker running') })
		await expect(started).toBeVisible()
		expect(errors).toEqual([])
	} finally {
		await client.query('DELETE FROM project WHERE id=$1', [projectId])
		await client.query('DELETE FROM online_hosts WHERE host_id=$1', [hostId])
		await client.query('DELETE FROM repository_locations_for_user_for_host WHERE host_id=$1', [hostId])
		await client.end()
	}
})
