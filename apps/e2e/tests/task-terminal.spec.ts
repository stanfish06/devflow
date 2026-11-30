import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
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

/** A task with one session that waits for the user, on the stack's own online daemon host. */
async function seedTask(input: { taskId: string; sessionId: string; sandbox: string; worktree: string }) {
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
			 VALUES ($1, $2, $3, $3, 'Terminal fixture', $4)`,
			[input.taskId, config.organizationId, config.userId, input.sandbox],
		)
		await client.query(
			`INSERT INTO sessions (id, organization_id, task_id, created_by, resource_owner_user_id,
			 host_id, working_directory, coding_agent, status, title, created_at, updated_at, last_activity_at)
			 VALUES ($1, $2, $3, $4, $4, $5, $6, 'claude', 'ready_for_input', 'Terminal fixture', $7, $7, $7)`,
			[input.sessionId, config.organizationId, input.taskId, config.userId, hostId, input.worktree, now],
		)
		await client.query('COMMIT')
	} finally {
		await client.end()
	}
}

async function removeTask(taskId: string) {
	const { client } = await connectToStack()
	try {
		await client.query('DELETE FROM sessions WHERE task_id = $1', [taskId])
		await client.query('DELETE FROM tasks WHERE id = $1', [taskId])
	} finally {
		await client.end()
	}
}

test.describe('task terminal', () => {
	test.skip(
		process.env.DEVFLOW_E2E_TERMINAL !== '1',
		'Opens a real shell on the local daemon host: set DEVFLOW_E2E_TERMINAL=1',
	)

	// A `none` task whose one session waits for the user on the stack's own online host.
	test.beforeAll(async () => {
		await expectStackUp()
		await seedTask({ taskId, sessionId, sandbox: 'none', worktree })
	})

	test.afterAll(async () => {
		await removeTask(taskId)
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

test.describe('task terminal in a VM', () => {
	test.skip(
		process.env.DEVFLOW_E2E_TERMINAL !== '1' || process.env.DEVFLOW_E2E_VM !== '1',
		'Opens a shell in a Lima VM (minutes, several GB of disk): set DEVFLOW_E2E_TERMINAL=1 and DEVFLOW_E2E_VM=1',
	)
	test.skip(spawnSync('limactl', ['--version']).status !== 0, 'limactl is not on PATH (run inside nix develop)')
	// A first VM provisions the base image.
	test.describe.configure({ timeout: 45 * 60_000 })

	const vmTaskId = randomUUID()
	const vmSessionId = randomUUID()
	const vmName = `devflow-task-${vmTaskId.replace(/-/g, '').slice(-12)}`
	// Under the workspaces root, like a real task's worktree; the task VM mounts it at the same path.
	const vmWorktree = join(
		process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'),
		'workspaces',
		`e2e-terminal-${vmTaskId.slice(-12)}`,
	)

	test.beforeAll(async () => {
		await expectStackUp()
		mkdirSync(vmWorktree, { recursive: true })
		await seedTask({ taskId: vmTaskId, sessionId: vmSessionId, sandbox: 'vm-task', worktree: vmWorktree })
	})

	test.afterAll(async () => {
		await removeTask(vmTaskId)
		spawnSync('limactl', ['--tty=false', 'delete', '--force', vmName], { timeout: 300_000 })
		rmSync(vmWorktree, { recursive: true, force: true })
	})

	test("opens a shell in the task's VM, in the worktree", async ({ page }) => {
		await page.goto(`/tasks/${vmTaskId}?session=${vmSessionId}`)
		const pane = page.getByRole('region', { name: 'Terminal' })
		await page.getByRole('button', { name: 'Terminal', exact: true }).click()
		await expect(pane).toBeVisible()
		// While the VM boots (or is first created) the pane says so; then the header shows where the shell is.
		await expect(pane.locator('.term-head .meta')).toHaveText(vmWorktree, { timeout: 40 * 60_000 })
		await expect(pane.locator('.term-head .term-kind')).toHaveText('vm-task')

		await pane.getByRole('textbox', { name: 'Terminal input' }).focus()
		await page.keyboard.type('pwd')
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 60_000 }).toContain(`\n${vmWorktree}`)
		await page.keyboard.type('cat /etc/os-release')
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 60_000 }).toMatch(/NAME="Ubuntu"/)

		// The shell holds the VM: closing it releases the lease (the idle stop is armed again).
		await pane.getByRole('button', { name: 'Close terminal' }).click()
		await expect(pane).toBeHidden()
	})
})

test.describe('task terminal in Docker', () => {
	test.skip(
		process.env.DEVFLOW_E2E_TERMINAL !== '1',
		'Opens a real shell on the local daemon host: set DEVFLOW_E2E_TERMINAL=1',
	)
	test.skip(
		spawnSync('docker', ['image', 'inspect', process.env.DEVFLOW_AGENT_IMAGE ?? 'devflow-agent:latest']).status !==
			0,
		'The devflow-agent image is not built (docker build -t devflow-agent:latest docker/devflow-agent)',
	)

	const dockerTaskId = randomUUID()
	const dockerSessionId = randomUUID()
	// Under the workspaces root, like a real task's worktree, so Docker (or Colima) can mount it.
	const dockerWorktree = join(
		process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'),
		'workspaces',
		`e2e-terminal-${dockerTaskId.slice(-12)}`,
	)

	test.beforeAll(async () => {
		await expectStackUp()
		mkdirSync(dockerWorktree, { recursive: true })
		await seedTask({
			taskId: dockerTaskId,
			sessionId: dockerSessionId,
			sandbox: 'docker',
			worktree: dockerWorktree,
		})
	})

	test.afterAll(async () => {
		await removeTask(dockerTaskId)
		// The terminal removes its container when the shell ends; this catches one a failed test left.
		const leftover = spawnSync(
			'docker',
			['ps', '-aq', '--filter', `name=devflow-term-${dockerTaskId.replace(/-/g, '').slice(-12)}-`],
			{ encoding: 'utf8' },
		)
		const ids = leftover.stdout?.split('\n').filter(Boolean) ?? []
		if (ids.length > 0) spawnSync('docker', ['rm', '-f', ...ids])
		rmSync(dockerWorktree, { recursive: true, force: true })
	})

	test("opens a shell in a fresh container from the agent's spec while the agent is idle", async ({ page }) => {
		await page.goto(`/tasks/${dockerTaskId}?session=${dockerSessionId}`)
		const pane = page.getByRole('region', { name: 'Terminal' })
		await page.getByRole('button', { name: 'Terminal', exact: true }).click()
		await expect(pane).toBeVisible()
		await expect(pane.locator('.term-head .meta')).toHaveText(dockerWorktree, { timeout: 60_000 })
		await expect(pane.locator('.term-head .term-kind')).toHaveText('fresh container (agent idle)')

		await pane.getByRole('textbox', { name: 'Terminal input' }).focus()
		await page.keyboard.type('pwd')
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 60_000 }).toContain(`\n${dockerWorktree}`)
		// Inside a container, not on the host.
		await page.keyboard.type('test -f /.dockerenv && echo in-$((20 + 3))-docker')
		await page.keyboard.press('Enter')
		await expect.poll(() => screenText(page), { timeout: 30_000 }).toContain('\nin-23-docker')

		await pane.getByRole('button', { name: 'Close terminal' }).click()
		await expect(pane).toBeHidden()
	})
})
