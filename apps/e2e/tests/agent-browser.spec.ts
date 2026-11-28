import { spawnSync } from 'node:child_process'

import { type Page, expect, test } from '@playwright/test'

import {
	archiveTask,
	E2E_PROJECT,
	ensureE2eRepo,
	expectStackUp,
	openE2eProject,
	startTask,
	waitForTurnEnd,
} from './helpers'

/** Settings → Projects → the e2e project → Agent sandbox. */
async function setProjectSandbox(page: Page, label: string): Promise<void> {
	await page.goto('/settings/projects')
	const select = page.getByRole('combobox', { name: `Agent sandbox for ${E2E_PROJECT}` })
	if (!(await select.isVisible().catch(() => false)))
		await page
			.getByRole('button', { name: new RegExp(`^${E2E_PROJECT}`) })
			.first()
			.click()
	await select.click()
	await page.getByRole('option', { name: label }).click()
	await expect(select).toHaveText(label)
}

/** Settings → Experiments → Agent browser; new sessions read it when they start. */
async function setAgentBrowser(page: Page, enabled: boolean): Promise<void> {
	await page.goto('/settings/experiments')
	const toggle = page.locator('#agent-browser-enabled')
	await expect(toggle).toBeVisible()
	if ((await toggle.getAttribute('aria-checked')) !== String(enabled)) await toggle.click()
	await expect(toggle).toHaveAttribute('aria-checked', String(enabled))
}

/**
 * The agent serves a page in its sandbox, then opens it in the task browser through its own
 * localhost. The browser stays running so the test can watch it in the pane.
 */
const browsePrompt = (serve: string, port: number) =>
	[
		`${serve} Wait until \`curl -s localhost:${port}\` answers.`,
		`Then call mcp__browser__start, then mcp__browser__navigate with the URL http://localhost:${port}.`,
		'Leave the browser running, and reply with only the page title that browser_navigate reported.',
	].join(' ')

/**
 * Opened while the turn runs, the pane covers the page with the agent shader once the agent uses
 * the browser, and offers Take control. Then back to the thread, whose Stop button tells when the
 * turn ends.
 *
 * The shader lasts only while the agent's calls run, and until the turn ends (at most 5 s after
 * its last call), which a polling `expect` can miss. So the page checks on every animation frame
 * and reads the shader and the toolbar status together, in the frame the shader first appears.
 */
async function expectAgentShaderDuringTurn(page: Page, timeout: number): Promise<void> {
	await page.getByRole('button', { name: /^Browser, / }).click()
	const pane = page.getByRole('main', { name: 'Browser' })
	await expect(pane).toBeVisible()
	const seen = await page.waitForFunction(
		() => {
			const shader = document.querySelector('main[aria-label="Browser"] .browser-shader')
			if (!shader) return null
			return {
				shader: shader.textContent ?? '',
				status: document.querySelector('main[aria-label="Browser"] .browser-status')?.textContent ?? '',
			}
		},
		undefined,
		{ polling: 'raf', timeout },
	)
	const { shader, status } = (await seen.jsonValue()) as { shader: string; status: string }
	expect(shader).toContain('Claude is using the browser')
	expect(shader).toContain('Take control')
	expect(status).toBe('Claude is driving')
	await page.goBack()
	await expect(pane).toHaveCount(0)
}

/**
 * The task sidebar's Browser row opens the live pane beside the session: it shows the page the
 * agent opened, and its canvas has drawn a frame. The turn has ended, so the agent no longer
 * drives it and the user may. Stop from the pane turns the browser off.
 */
async function expectLiveBrowserPane(page: Page, port: number): Promise<void> {
	await page.getByRole('button', { name: 'Browser, running' }).click()
	const pane = page.getByRole('main', { name: 'Browser' })
	await expect(pane.getByRole('status')).toHaveText('Running')
	await expect(pane.getByRole('textbox', { name: 'Address' })).toHaveValue(`http://localhost:${port}/`)
	await expect(pane.getByText('Claude is using the browser')).toHaveCount(0)
	await expect(pane.getByRole('button', { name: 'Reload' })).toBeEnabled()
	await expect(page.locator('.task-thread.task-right')).toBeVisible()
	// The canvas takes the frame's size once it has drawn one.
	await expect(pane.locator('canvas.browser-canvas')).toHaveAttribute('width', /^[1-9]\d*$/, { timeout: 30_000 })
	await pane.getByRole('button', { name: 'Stop browser' }).click()
	await expect(pane.getByRole('heading', { name: 'Browser is off' })).toBeVisible({ timeout: 30_000 })
	await expect(page.getByRole('button', { name: 'Browser, off' })).toBeVisible()
}

test.describe('Agent browser', () => {
	// Each case needs a sandbox; without either, the settings below are left alone.
	test.skip(
		process.env.DEVFLOW_E2E_VM !== '1' && process.env.DEVFLOW_E2E_DOCKER !== '1',
		'Needs a sandbox: set DEVFLOW_E2E_VM=1 (Lima) or DEVFLOW_E2E_DOCKER=1 (devflow-agent image)',
	)
	test.describe.configure({ timeout: 45 * 60_000 })

	test.beforeAll(async ({ browser }) => {
		await expectStackUp()
		ensureE2eRepo()
		const page = await browser.newPage()
		await setAgentBrowser(page, true)
		await page.close()
	})

	test.afterAll(async ({ browser }) => {
		const page = await browser.newPage()
		await setProjectSandbox(page, 'Host default')
		await setAgentBrowser(page, false)
		await page.close()
	})

	test("the browser reaches a dev server on the agent's own localhost in its VM", async ({ page }) => {
		test.skip(
			process.env.DEVFLOW_E2E_VM !== '1',
			'Creates Lima VMs (minutes, several GB of disk): set DEVFLOW_E2E_VM=1',
		)
		test.skip(spawnSync('limactl', ['--version']).status !== 0, 'limactl is not on PATH (run inside nix develop)')
		await openE2eProject(page)
		await setProjectSandbox(page, 'VM (Docker inside)')
		await openE2eProject(page)
		const taskId = await startTask(page, {
			prompt: browsePrompt('Run `docker run -d -p 18080:80 --name e2e-browser-web nginx:alpine`.', 18080),
			vm: 'Own VM',
		})
		await expectAgentShaderDuringTurn(page, 40 * 60_000)
		await waitForTurnEnd(page, 40 * 60_000)
		// The browser runs on the host, where nothing listens on 18080: only the bridge into the VM
		// can have served nginx's page.
		await expect(page.getByText('Opened localhost:18080').first()).toBeVisible()
		await expect(page.getByText(/^Welcome to nginx!?\.?$/).first()).toBeVisible()
		await expectLiveBrowserPane(page, 18080)
		await archiveTask(page, taskId)
	})

	test("the browser reaches a dev server on the agent's own localhost in its Docker container", async ({ page }) => {
		test.skip(
			process.env.DEVFLOW_E2E_DOCKER !== '1',
			'Runs Claude Code in the devflow-agent Docker image: set DEVFLOW_E2E_DOCKER=1',
		)
		await openE2eProject(page)
		await setProjectSandbox(page, 'Docker (Claude Code)')
		await openE2eProject(page)
		const taskId = await startTask(page, {
			prompt: browsePrompt(
				'Write an index.html whose <title> is "Agent browser e2e" into a new temporary directory, then serve that directory with `python3 -m http.server 18081` in the background.',
				18081,
			),
		})
		await expectAgentShaderDuringTurn(page, 240_000)
		await waitForTurnEnd(page)
		await expect(page.getByText('Opened localhost:18081').first()).toBeVisible()
		await expect(page.getByText(/^"?Agent browser e2e"?\.?$/).first()).toBeVisible()
		await expectLiveBrowserPane(page, 18081)
		await archiveTask(page, taskId)
	})
})
