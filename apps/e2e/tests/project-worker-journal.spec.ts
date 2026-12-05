import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import type { Client } from 'pg'

import { chooseModel } from './helpers'
import { connectToStack } from './stack-database'
import { nativeFixture, workerJournal } from './worker-native-fixture'

type ProjectWorker = {
	client: Client
	fixture: Awaited<ReturnType<typeof nativeFixture>>
	projectId: string
	taskId: string
	sessionId: string
	card: Locator
	journal: NonNullable<ReturnType<typeof workerJournal>>
	beforeThread: string
	resultPath: string
	crash: () => Promise<void>
	restart: () => void
	progress: (message: string) => void
}

async function withRunningWorker(
	page: Page,
	testInfo: TestInfo,
	launch: 'draft' | 'direct',
	verify: (worker: ProjectWorker) => Promise<void>,
) {
	page.setDefaultTimeout(15_000)
	const { config, client } = await connectToStack()
	const fixture = await nativeFixture(config.userId, config.organizationId)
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
		milestone = 'waiting for native Bash and its SQLite commit'
		await expect.poll(() => fixture.firstOutput, { timeout: 45_000 }).toContain(fixture.receipt)
		await expect
			.poll(
				() =>
					workerJournal(session!.id)?.rows.some(
						(entry) => entry.event_type === 'tool_result' && entry.payload.includes(fixture.receipt),
					),
				{ timeout: 45_000, intervals: [500, 1000] },
			)
			.toBe(true)
		const journal = workerJournal(session!.id)!
		expect(
			journal.rows.some((entry) => entry.event_type === 'tool_call' && entry.payload.includes('bash -c')),
		).toBe(true)
		await testInfo.attach('worker-running', { body: await card.screenshot(), contentType: 'image/png' })
		const beforeSession = (
			await client.query('SELECT coding_agent_session_id,working_directory FROM sessions WHERE id=$1', [
				session!.id,
			])
		).rows[0]
		const beforeThread = beforeSession.coding_agent_session_id
		expect(beforeSession.working_directory).toMatch(/^~\/\.devflow\/workspaces\/[a-z0-9-]+$/)
		const resultPath = join(fixture.run, beforeSession.working_directory.slice(2), 'issue-18.resolved')
		expect(beforeThread).toBeTruthy()
		await verify({
			client,
			fixture,
			projectId,
			taskId: taskId!,
			sessionId: session!.id,
			card,
			journal,
			beforeThread,
			resultPath,
			crash: () => daemon.crash(),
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
		await client.query('DELETE FROM repository_locations_for_user_for_host WHERE host_id=$1', [fixture.hostId])
		await client.query('DELETE FROM online_hosts WHERE host_id=$1', [fixture.hostId])
		await client.end()
	}
}

test('a draft worker starts, pauses, resumes the same native thread and kills its active turn', async ({
	page,
}, testInfo) => {
	test.setTimeout(140_000)
	await withRunningWorker(
		page,
		testInfo,
		'draft',
		async ({ client, fixture, taskId, sessionId, card, journal, beforeThread, resultPath, progress }) => {
			const states: { worker: string | null; agent: string | null }[] = []
			const capture = async (filename: string) => {
				states.push({
					worker: await card.locator('[data-worker-state]').getAttribute('data-worker-state'),
					agent: await card.locator('[data-worker-agent]').getAttribute('data-worker-agent'),
				})
				await card.screenshot({ path: join(fixture.run, filename) })
			}
			const action = async (label: string) => {
				await card.hover()
				await card.getByRole('button', { name: /Worker actions/ }).click()
				await page.getByText(label, { exact: true }).last().click()
			}
			progress('pausing the live native turn')
			await action('Pause worker')
			await expect(card.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'paused')
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'interrupted', {
				timeout: 20_000,
			})
			await page.reload()
			await expect(card.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'paused')
			await capture('paused.png')
			progress('resuming from saved shell output on the original thread')
			fixture.beginRecovery({ holdAfterShell: true })
			await action('Resume worker')
			await expect.poll(() => existsSync(resultPath), { timeout: 25_000 }).toBe(true)
			expect(readFileSync(resultPath, 'utf8').trim()).toBe(fixture.receipt)
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'running')
			expect(
				(await client.query('SELECT coding_agent_session_id FROM sessions WHERE id=$1', [sessionId])).rows[0]
					.coding_agent_session_id,
			).toBe(beforeThread)
			await capture('resumed.png')
			progress('killing the resumed native turn')
			page.once('dialog', (dialog) => dialog.accept())
			await action('Kill worker')
			await expect(card.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'killed')
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'interrupted', {
				timeout: 20_000,
			})
			await page.reload()
			await expect(card.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'killed')
			await capture('killed.png')
			expect(readFileSync(join(fixture.run, 'reads'), 'utf8')).toBe('read\n')
			expect(fixture.commands).toBe(2)
			writeFileSync(
				join(fixture.run, 'controls.json'),
				JSON.stringify(
					{ taskId, sessionId, thread: beforeThread, states, file: journal.file, receipt: fixture.receipt },
					null,
					2,
				),
			)
		},
	)
})

test('a project worker recovers the real Bash result after its daemon and native transcript are lost', async ({
	page,
}, testInfo) => {
	test.setTimeout(8 * 60_000)
	await withRunningWorker(
		page,
		testInfo,
		'direct',
		async ({
			client,
			fixture,
			projectId,
			taskId,
			sessionId,
			card,
			journal,
			beforeThread,
			resultPath,
			crash,
			restart,
			progress,
		}) => {
			await crash()
			const lostProfile = join(fixture.run, 'lost-native-profile')
			renameSync(fixture.profile, lostProfile)
			mkdirSync(fixture.profile)
			writeFileSync(join(fixture.profile, 'config.toml'), fixture.config)
			if (process.env.DEVFLOW_E2E_WORKER_RESTART === 'manual') {
				progress('awaiting authorized supervisor restart in ' + fixture.run)
				writeFileSync(
					join(fixture.run, 'awaiting-supervisor-restart'),
					JSON.stringify({ taskId, sessionId, file: journal.file }),
				)
				await expect
					.poll(() => existsSync(join(fixture.run, 'supervisor-restarted')), { timeout: 100_000 })
					.toBe(true)
			}
			progress('waiting for the managed stale-host sweeper to observe the crash')
			await expect
				.poll(
					async () =>
						(await client.query('SELECT status FROM online_hosts WHERE host_id=$1', [fixture.hostId]))
							.rows[0]?.status,
					{ timeout: 195_000, intervals: [2000] },
				)
				.toBe('offline')
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'lost', {
				timeout: 10_000,
			})
			progress('recovering from SQLite with a fresh native profile')
			expect(workerJournal(sessionId, journal.file)!.rows.slice(0, journal.rows.length)).toEqual(journal.rows)
			fixture.beginRecovery()
			restart()
			await expect.poll(() => fixture.recoveredPrompt, { timeout: 90_000 }).toContain(fixture.receipt)
			await expect.poll(() => existsSync(resultPath), { timeout: 25_000 }).toBe(true)
			expect(readFileSync(resultPath, 'utf8').trim()).toBe(fixture.receipt)
			expect(readFileSync(join(fixture.run, 'reads'), 'utf8')).toBe('read\n')
			expect(fixture.commands).toBe(2)
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'ready_for_input', {
				timeout: 20_000,
			})
			await page.reload()
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'ready_for_input')
			const afterThread = (
				await client.query('SELECT coding_agent_session_id FROM sessions WHERE id=$1', [sessionId])
			).rows[0].coding_agent_session_id
			expect(afterThread).toBeTruthy()
			expect(afterThread).not.toEqual(beforeThread)
			await expect
				.poll(
					() =>
						workerJournal(sessionId, journal.file)?.rows.filter(
							(entry) => entry.event_type === 'tool_result',
						).length,
				)
				.toBe(2)
			await testInfo.attach('worker-recovered', { body: await card.screenshot(), contentType: 'image/png' })
			await card.getByRole('button', { name: /^Resolve issue/ }).click()
			const turn = page.locator('button.worked').first()
			await expect(turn).toBeVisible()
			if ((await turn.getAttribute('aria-expanded')) === 'false') await turn.click()
			await page
				.getByRole('button', { name: /bash -c/i })
				.first()
				.click()
			const shellOutput = page.locator('.cmd').filter({ hasText: fixture.receipt }).first()
			await expect(shellOutput.locator('pre')).toContainText(fixture.receipt)
			await testInfo.attach('board-shell-output', {
				body: await shellOutput.screenshot({ path: join(fixture.run, 'board-shell-output.png') }),
				contentType: 'image/png',
			})
			writeFileSync(
				join(fixture.run, 'evidence.json'),
				JSON.stringify(
					{
						projectId,
						taskId,
						sessionId,
						firstThread: beforeThread,
						restoredThread: afterThread,
						sqlite: journal.file,
						rows: workerJournal(sessionId, journal.file)!.rows,
					},
					null,
					2,
				),
			)
		},
	)
})
