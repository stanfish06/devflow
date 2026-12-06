import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test, type Page, type TestInfo } from '@playwright/test'

import { withProjectWorker, type BoardWorker } from './project-worker-harness'
import { workerJournal } from './worker-native-fixture'

type ProjectWorker = BoardWorker & {
	journal: NonNullable<ReturnType<typeof workerJournal>>
	beforeThread: string
	resultPath: string
}
async function withRunningWorker(
	page: Page,
	testInfo: TestInfo,
	launch: 'draft' | 'direct',
	verify: (worker: ProjectWorker) => Promise<void>,
) {
	await withProjectWorker(page, launch, async (worker) => {
		const { fixture, client, taskId, sessionId, card } = worker
		worker.progress('waiting for native Bash and its SQLite commit')
		await expect.poll(() => fixture.firstOutput, { timeout: 45_000 }).toContain(fixture.receipt)
		await expect
			.poll(
				() =>
					workerJournal(fixture.stateDirectory, taskId, sessionId)?.rows.some(
						(entry) => entry.event_type === 'tool_result' && entry.payload.includes(fixture.receipt),
					),
				{ timeout: 45_000, intervals: [500, 1000] },
			)
			.toBe(true)
		const journal = workerJournal(fixture.stateDirectory, taskId, sessionId)!
		expect(
			journal.rows.some((entry) => entry.event_type === 'tool_call' && entry.payload.includes('bash -c')),
		).toBe(true)
		await testInfo.attach('worker-running', { body: await card.screenshot(), contentType: 'image/png' })
		const beforeSession = (
			await client.query('SELECT coding_agent_session_id,working_directory FROM sessions WHERE id=$1', [
				sessionId,
			])
		).rows[0]
		const beforeThread = beforeSession.coding_agent_session_id
		expect(beforeSession.working_directory).toMatch(/^~\/\.devflow\/workspaces\/[a-z0-9-]+$/)
		const resultPath = join(fixture.run, beforeSession.working_directory.slice(2), 'issue-18.resolved')
		expect(beforeThread).toBeTruthy()
		await verify({ ...worker, journal, beforeThread, resultPath })
	})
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
			expect(
				workerJournal(fixture.stateDirectory, taskId, sessionId, journal.file)!.rows.slice(
					0,
					journal.rows.length,
				),
			).toEqual(journal.rows)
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
						workerJournal(fixture.stateDirectory, taskId, sessionId, journal.file)?.rows.filter(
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
						rows: workerJournal(fixture.stateDirectory, taskId, sessionId, journal.file)!.rows,
					},
					null,
					2,
				),
			)
		},
	)
})
