import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { expectStackUp } from './helpers'
import { connectToStack } from './stack-database'

const taskId = randomUUID()
const sessionId = randomUUID()
// The daemon runs on this machine with the stack, so the worktree can be any local directory.
const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'devflow-terminal-')))

/** What the terminal shows; the canvas holds no text, so TerminalPane exposes it on its element. */
const screenText = (page: Page) =>
	page
		.locator('.task-term .term-view')
		.evaluate((element) => (element as HTMLElement & { terminalText?: () => string }).terminalText?.() ?? '')

test.describe('task terminal', () => {
	test.skip(
		process.env.DEVFLOW_E2E_TERMINAL !== '1',
		'Opens a real shell on the local daemon host: set DEVFLOW_E2E_TERMINAL=1',
	)

	// A `none` task whose one session waits for the user on the stack's own online host.
	test.beforeAll(async () => {
		await expectStackUp()
		const { client, config } = await connectToStack()
		try {
			const host = await client.query<{ host_id: string }>(
				`SELECT host_id FROM online_hosts WHERE organization_id = $1 AND user_id = $2 AND status = 'online'
				 ORDER BY last_seen DESC LIMIT 1`,
				[config.organizationId, config.userId],
			)
			const hostId = host.rows[0]?.host_id
			if (!hostId) throw new Error('No online daemon host: start the stack with `bun run devflow up`')
			const now = Date.now()
			await client.query('BEGIN')
			await client.query(
				`INSERT INTO tasks (id, organization_id, created_by, resource_owner_user_id, name, sandbox)
				 VALUES ($1, $2, $3, $3, 'Terminal fixture', 'none')`,
				[taskId, config.organizationId, config.userId],
			)
			await client.query(
				`INSERT INTO sessions (id, organization_id, task_id, created_by, resource_owner_user_id,
				 host_id, working_directory, coding_agent, status, title, created_at, updated_at, last_activity_at)
				 VALUES ($1, $2, $3, $4, $4, $5, $6, 'claude', 'ready_for_input', 'Terminal fixture', $7, $7, $7)`,
				[sessionId, config.organizationId, taskId, config.userId, hostId, worktree, now],
			)
			await client.query('COMMIT')
		} finally {
			await client.end()
		}
	})

	test.afterAll(async () => {
		const { client } = await connectToStack()
		try {
			await client.query('DELETE FROM sessions WHERE task_id = $1', [taskId])
			await client.query('DELETE FROM tasks WHERE id = $1', [taskId])
		} finally {
			await client.end()
		}
		rmSync(worktree, { recursive: true, force: true })
	})

	test('opens a shell in the worktree from the Terminal row', async ({ page }) => {
		await page.goto(`/tasks/${taskId}?session=${sessionId}`)
		const pane = page.getByRole('region', { name: 'Terminal' })
		await expect(pane).toBeHidden()
		await page.getByRole('button', { name: 'Terminal', exact: true }).click()
		await expect(pane).toBeVisible()
		// The header shows the working directory once the daemon has opened the PTY.
		await expect(pane.locator('.term-head .meta')).toHaveText(worktree, { timeout: 30_000 })

		await pane.getByRole('textbox', { name: 'Terminal input' }).focus()
		await page.keyboard.type('pwd')
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 30_000 }).toContain(`\n${worktree}`)
	})

	test('⌃` opens and focuses the terminal, and leaving the alternate screen restores the shell', async ({ page }) => {
		await page.goto(`/tasks/${taskId}?session=${sessionId}`)
		const pane = page.getByRole('region', { name: 'Terminal' })
		// The row is enabled once the task's session has synced, which is when ⌃` can open the pane.
		await expect(page.getByRole('button', { name: 'Terminal', exact: true })).toBeEnabled()
		await expect(pane).toBeHidden()
		await page.keyboard.press('Control+Backquote')
		await expect(pane).toBeVisible()
		await expect(pane.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
		await expect(pane.locator('.term-head .meta')).toHaveText(worktree, { timeout: 30_000 })

		await page.keyboard.type('echo before-$((40 + 2))')
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 30_000 }).toContain('\nbefore-42')

		// A full-screen program's screen replaces the shell's, then hands it back untouched.
		await page.keyboard.type("printf '\\e[?1049h'")
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 30_000 }).not.toContain('before-42')
		await page.keyboard.type("printf '\\e[?1049l'")
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 30_000 }).toContain('\nbefore-42')
		await expect.poll(() => screenText(page)).toContain("printf '\\e[?1049h'")

		// ⌃` again moves focus to the composer, and back.
		await page.keyboard.press('Control+Backquote')
		await expect(pane.getByRole('textbox', { name: 'Terminal input' })).not.toBeFocused()
		await page.keyboard.press('Control+Backquote')
		await expect(pane.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
	})

	test('a reload reattaches to the same shell and replays its output; close ends it', async ({ page }) => {
		await page.goto(`/tasks/${taskId}?session=${sessionId}`)
		const pane = page.getByRole('region', { name: 'Terminal' })
		// The row's name gains the shell's status once connected.
		await page.getByRole('button', { name: /^Terminal/ }).click()
		await expect(pane.locator('.term-head .meta')).toHaveText(worktree, { timeout: 30_000 })

		await pane.getByRole('textbox', { name: 'Terminal input' }).focus()
		await page.keyboard.type('echo marker-$RANDOM')
		await page.keyboard.press('Enter')
		let marker = ''
		await expect
			.poll(
				async () => {
					marker = /\n(marker-\d+)/.exec(await screenText(page))?.[1] ?? ''
					return marker
				},
				{ timeout: 30_000 },
			)
			.not.toBe('')

		// The pane's open state is kept per task, and the daemon kept the shell for the new socket.
		await page.reload()
		await expect(pane).toBeVisible()
		await expect(pane.locator('.term-head .meta')).toHaveText(worktree, { timeout: 30_000 })
		await expect.poll(() => screenText(page), { timeout: 30_000 }).toContain(`\n${marker}`)

		// Close ends the shell and hides the pane; reopening starts a fresh one without the marker.
		await pane.getByRole('button', { name: 'Close terminal' }).click()
		await expect(pane).toBeHidden()
		await page.getByRole('button', { name: /^Terminal/ }).click()
		await expect(pane.locator('.term-head .meta')).toHaveText(worktree, { timeout: 30_000 })
		await expect.poll(() => screenText(page), { timeout: 30_000 }).not.toContain(marker)
		await pane.getByRole('button', { name: 'Close terminal' }).click()
	})
})
