import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Exit, Scope } from 'effect'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { createBrowserMcpServer, createClaudeBrowserTools } from '@/agents/claudecode/mcp/browser-server'
import {
	BROWSER_TOOLS,
	type BrowserToolContext,
	EVALUATE_RESULT_MAX_CHARS,
	formatEvaluateResult,
	normalizeBrowserUrl,
} from '@/browser/browser-tools'
import { makeNetworkBridge } from '@/browser/network-bridge'
import { createScreenshotStore, type ScreenshotStore } from '@/browser/screenshot-store'
import { BrowserTaskUnknownError, BrowserUserInControlError } from '@/effects/services/browser/browser.errors'
import { makeBrowserService } from '@/effects/services/browser/browser.layer'
import type { BrowserService } from '@/effects/services/browser/browser.service'

import { makeFakeBrowserLauncher } from '../mocks/browser.mock'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const SESSION_ID = '0196a7b2-5c1e-7000-8000-0000000000aa'

/** The real bridge, on a host where no agent container or VM runs. */
const idleSandboxes = makeNetworkBridge({
	socksForward: (vm) => Promise.reject(new Error(`no VM ${vm}`)),
	liveAgentContainer: async () => null,
	execDial: () => Promise.reject(new Error('no container')),
})

let home: string
let scope: Scope.Closeable
let browser: BrowserService['Service']
let fake: ReturnType<typeof makeFakeBrowserLauncher>

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), 'claude-browser-tools-'))
	fake = makeFakeBrowserLauncher()
	scope = Scope.makeUnsafe()
	browser = await Effect.runPromise(
		makeBrowserService({
			launcher: fake.launcher,
			home,
			taskSandbox: (taskId) =>
				taskId === TASK_ID
					? Effect.succeed('none' as const)
					: Effect.fail(new BrowserTaskUnknownError({ taskId })),
			bridge: idleSandboxes,
		}).pipe(Scope.provide(scope)),
	)
})

afterEach(async () => {
	await Effect.runPromise(Scope.close(scope, Exit.void))
	await rm(home, { recursive: true, force: true })
})

function tools(screenshots?: ScreenshotStore) {
	const context: BrowserToolContext = {
		taskId: TASK_ID,
		sessionId: SESSION_ID,
		agent: 'claude',
		...(screenshots ? { screenshots } : {}),
	}
	const byName = new Map(createClaudeBrowserTools(browser, context).map((tool) => [tool.name, tool]))
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const tool = byName.get(name)
		if (!tool) throw new Error(`no tool ${name}`)
		return tool.handler(args as never, {})
	}
	return { byName, call }
}

describe('Claude browser tools', () => {
	test('registers the whole tool set', () => {
		const names = [
			'start',
			'restart',
			'stop',
			'status',
			'navigate',
			'back',
			'forward',
			'reload',
			'wait_for',
			'snapshot',
			'screenshot',
			'console',
			'network',
			'click',
			'type',
			'press',
			'select',
			'hover',
			'resize',
			'evaluate',
		]
		expect([...tools().byName.keys()]).toEqual(names)
		expect(BROWSER_TOOLS.map((tool) => tool.name)).toEqual(names)
		expect(tools().byName.get('navigate')?.inputSchema).toHaveProperty('url')
	})

	test('no browser server for a session without a task', () => {
		expect(createBrowserMcpServer(browser, { taskId: null, sessionId: SESSION_ID })).toBeNull()
		expect(createBrowserMcpServer(browser, { taskId: TASK_ID, sessionId: SESSION_ID })).toMatchObject({
			type: 'sdk',
			name: 'browser',
		})
	})

	test('navigate and snapshot tell the agent to start the browser first', async () => {
		const { call } = tools()
		const notRunning = {
			content: [{ type: 'text', text: 'The task browser is not running. Call browser_start.' }],
			isError: true,
		}
		expect(await call('navigate', { url: 'http://localhost:5173' })).toEqual(notRunning)
		expect(await call('snapshot')).toEqual(notRunning)
		expect(await call('status')).toEqual({
			content: [{ type: 'text', text: 'The task browser is stopped. Call browser_start to start it.' }],
		})
	})

	test('a crash fails the call in flight and later calls with "call browser_restart", which brings the page back', async () => {
		const { call } = tools()
		await call('start')
		const launch = fake.launches[0]
		if (!launch) throw new Error('no launch')
		await call('navigate', { url: 'http://localhost:5173/signup' })
		launch.page.onGoto = () => launch.page.closed
		const inFlight = call('navigate', { url: 'http://localhost:5173/next' })
		await new Promise((resolve) => setTimeout(resolve, 10))
		launch.crash()
		launch.page.close(
			Object.assign(new Error('page.goto: Target page, context or browser has been closed'), {
				name: 'TargetClosedError',
			}),
		)
		const crashed = {
			content: [
				{
					type: 'text',
					text: 'The task browser crashed. Call browser_restart to start it again on the same profile and page.',
				},
			],
			isError: true,
		}
		expect(await inFlight).toEqual(crashed)
		expect(await call('snapshot')).toEqual(crashed)
		expect(await call('console')).toEqual(crashed)
		expect(await call('status')).toEqual({
			content: [
				{
					type: 'text',
					text: 'The task browser crashed (Chromium exited unexpectedly). Call browser_restart to start it again on the same profile and page.',
				},
			],
		})

		expect(await call('restart')).toEqual({
			content: [
				{
					type: 'text',
					text: 'The task browser restarted and is running.\nURL: http://localhost:5173/signup\nTitle: (untitled)',
				},
			],
		})
		expect(fake.launches[1]?.page.visited).toEqual(['http://localhost:5173/signup'])
	})

	test('a browser that lost its way into the VM says to restart it', async () => {
		const { call } = tools()
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.onGoto = () =>
			Promise.reject(new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED at http://localhost:5173/'))
		const result = await call('navigate', { url: 'http://localhost:5173/' })
		expect(result.isError).toBe(true)
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining('Call browser_restart to connect again.'),
		})
	})

	test('start, navigate, snapshot and stop return text content', async () => {
		const { call } = tools()
		expect(await call('start')).toEqual({
			content: [{ type: 'text', text: 'The task browser is running.\nURL: about:blank\nTitle: (untitled)' }],
		})

		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.onGoto = async (url) => {
			page.currentUrl = `${url}signup`
			page.currentTitle = 'Sign up'
			return { url: page.currentUrl, status: 200 }
		}
		expect(await call('navigate', { url: 'localhost:5173' })).toEqual({
			content: [{ type: 'text', text: 'Opened http://localhost:5173/signup\nStatus: 200\nTitle: Sign up' }],
		})
		expect(page.visited).toEqual(['http://localhost:5173/'])

		page.snapshotText = '- heading "Sign up" [level=1] [ref=e2]\n- button "Create account" [ref=e5]'
		const snapshot = await call('snapshot')
		expect(snapshot.isError).toBeUndefined()
		expect(snapshot.content).toEqual([
			{
				type: 'text',
				text: [
					'Page: Sign up',
					'URL: http://localhost:5173/signup',
					'Elements are marked [ref=eN]; a ref stays valid until the next snapshot.',
					'```yaml',
					'- heading "Sign up" [level=1] [ref=e2]',
					'- button "Create account" [ref=e5]',
					'```',
				].join('\n'),
			},
		])

		expect(await call('stop')).toEqual({ content: [{ type: 'text', text: 'The task browser is stopped.' }] })
		expect(fake.launches[0]?.closed).toBe(true)
	})

	test('navigation failures are tool errors with a hint', async () => {
		const { call } = tools()
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.onGoto = () =>
			Promise.reject(
				new Error(
					'page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/\nCall log:\n  - navigating to "http://localhost:5173/"',
				),
			)
		expect(await call('navigate', { url: 'http://localhost:5173' })).toEqual({
			content: [
				{
					type: 'text',
					text: 'Opening http://localhost:5173/ failed: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/\nNothing is listening at that address. Is the dev server running?',
				},
			],
			isError: true,
		})
	})

	test('navigate refuses non-http URLs without touching the page', async () => {
		const { call } = tools()
		await call('start')
		const result = await call('navigate', { url: 'file:///etc/passwd' })
		expect(result).toEqual({
			content: [
				{ type: 'text', text: 'Only http and https URLs can be opened in the task browser, not file: URLs.' },
			],
			isError: true,
		})
		expect(fake.launches[0]?.page.visited).toEqual([])
	})

	test('start tells the agent to start itself first when its Docker sandbox has no container', async () => {
		const docker = await Effect.runPromise(
			makeBrowserService({
				launcher: fake.launcher,
				home,
				taskSandbox: () => Effect.succeed('docker' as const),
				bridge: idleSandboxes,
			}).pipe(Scope.provide(scope)),
		)
		const start = createClaudeBrowserTools(docker, { taskId: TASK_ID, sessionId: SESSION_ID, agent: 'claude' })[0]
		expect(await start?.handler({}, {})).toEqual({
			content: [
				{
					type: 'text',
					text: 'Start the agent in this task first; the Docker sandbox has no running container.',
				},
			],
			isError: true,
		})
		expect(fake.launches).toHaveLength(0)
	})

	test('navigate and snapshot drive the page as the agent; lifecycle tools do not', async () => {
		const { call } = tools()
		await call('start')
		await call('status')
		expect((await Effect.runPromise(browser.status(TASK_ID))).driver).toEqual({ kind: 'idle' })
		await call('navigate', { url: 'localhost:5173' })
		expect((await Effect.runPromise(browser.status(TASK_ID))).driver).toEqual({ kind: 'agent', agent: 'claude' })
		await Effect.runPromise(browser.turnEnded(SESSION_ID))
		await call('snapshot')
		expect((await Effect.runPromise(browser.status(TASK_ID))).driver).toEqual({ kind: 'agent', agent: 'claude' })
	})

	test('a call that waited out the user in control tells the agent to try again', async () => {
		const userInControl: BrowserService['Service'] = {
			...browser,
			withAgentLease: (request) => Effect.fail(new BrowserUserInControlError({ taskId: request.taskId })),
		}
		const byName = new Map(
			createClaudeBrowserTools(userInControl, { taskId: TASK_ID, sessionId: SESSION_ID, agent: 'claude' }).map(
				(tool) => [tool.name, tool],
			),
		)
		const expected = {
			content: [{ type: 'text', text: 'The user is controlling the browser. Try again shortly.' }],
			isError: true,
		}
		expect(await byName.get('navigate')?.handler({ url: 'http://localhost:5173' }, {})).toEqual(expected)
		expect(await byName.get('snapshot')?.handler({}, {})).toEqual(expected)
		const pageCalls: Array<[string, Record<string, unknown>]> = [
			['back', {}],
			['forward', {}],
			['reload', {}],
			['wait_for', { ms: 10 }],
			['click', { ref: 'e5' }],
			['type', { ref: 'e3', text: 'a@b.test' }],
			['press', { key: 'Enter' }],
			['select', { ref: 'e7', value: 'pro' }],
			['hover', { ref: 'e5' }],
			['resize', { width: 390, height: 844 }],
			['evaluate', { expression: 'document.title' }],
		]
		for (const [name, args] of pageCalls) {
			expect(await byName.get(name)?.handler(args as never, {}), name).toEqual(expected)
		}
	})

	test('status says when the user has taken control', async () => {
		const { call } = tools()
		await call('start')
		await Effect.runPromise(browser.takeControl(TASK_ID))
		expect(await call('status')).toEqual({
			content: [
				{
					type: 'text',
					text: 'The task browser is running.\nURL: about:blank\nTitle: (untitled)\nThe user has taken control of it; page actions wait until they hand it back.',
				},
			],
		})
	})

	test('screenshot returns the image for the model and a reference to its task artifact', async () => {
		const uploads: string[] = []
		const screenshots = createScreenshotStore({
			uploader: {
				uploadS3Artifact: async ({ fileName }) => {
					uploads.push(fileName)
					return { artifactId: 'artifact-1' }
				},
			},
			taskSlug: () => 'signup-form',
			storagePath: (taskId) => join(home, 'artifacts', taskId),
		})
		const { call } = tools(screenshots)
		expect(await call('screenshot')).toEqual({
			content: [{ type: 'text', text: 'The task browser is not running. Call browser_start.' }],
			isError: true,
		})
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.currentUrl = 'http://localhost:5173/signup'

		const result = await call('screenshot')
		expect(result.isError).toBeUndefined()
		expect(result.content).toEqual([
			{
				type: 'text',
				text: 'Screenshot of http://localhost:5173/signup (1280×800)\n![screenshot](.devflow/tasks/signup-form/browser/0000aa/001-signup.jpg)',
			},
			{
				type: 'image',
				data: Buffer.from(page.screenshotBytes).toString('base64'),
				mimeType: 'image/jpeg',
			},
		])
		expect(uploads).toEqual(['browser/0000aa/001-signup.jpg'])
		expect(await readFile(join(home, 'artifacts', TASK_ID, 'browser/0000aa/001-signup.jpg'))).toEqual(
			Buffer.from(page.screenshotBytes),
		)

		const full = await call('screenshot', { fullPage: true })
		expect(full.content[0]).toEqual({
			type: 'text',
			text: 'Screenshot of http://localhost:5173/signup (1280×2400, full page)\n![screenshot](.devflow/tasks/signup-form/browser/0000aa/002-signup.jpg)',
		})
		expect(page.screenshots).toEqual([
			{ fullPage: false, timeoutMs: 15_000 },
			{ fullPage: true, timeoutMs: 15_000 },
		])
		// Like the page tools, a screenshot drives the page as the agent.
		expect((await Effect.runPromise(browser.status(TASK_ID))).driver).toEqual({ kind: 'agent', agent: 'claude' })
	})

	test('a screenshot that could not be kept still reaches the model, without a reference', async () => {
		const screenshots: ScreenshotStore = { save: () => Promise.reject(new Error('disk full')) }
		const { call } = tools(screenshots)
		await call('start')
		const result = await call('screenshot')
		expect(result.content).toEqual([
			{
				type: 'text',
				text: "Screenshot of about:blank (1280×800)\nIt could not be saved to the task's artifacts, so the user does not see it.",
			},
			expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' }),
		])
	})

	test('a failed capture is a tool error', async () => {
		const { call } = tools()
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.onScreenshot = () => Promise.reject(new Error('page.screenshot: Timeout 15000ms exceeded.'))
		expect(await call('screenshot')).toEqual({
			content: [{ type: 'text', text: 'Taking a screenshot failed: page.screenshot: Timeout 15000ms exceeded.' }],
			isError: true,
		})
	})

	test('invalid arguments are a tool error, not a thrown exception', async () => {
		const navigate = BROWSER_TOOLS.find((tool) => tool.name === 'navigate')
		if (!navigate) throw new Error('no navigate tool')
		const result = await Effect.runPromise(
			navigate.execute(browser, { taskId: TASK_ID, sessionId: SESSION_ID, agent: 'codex' }, { url: 42 }),
		)
		expect(result.isError).toBe(true)
		expect(result.text).toContain('Invalid arguments for browser_navigate')
	})
})

const SIGNUP_SNAPSHOT = [
	'- heading "Sign up" [level=1] [ref=e2]',
	'- textbox "Email" [ref=e3]',
	'- combobox "Plan" [ref=e7]:',
	'  - option "Free" [selected]',
	'  - option "Pro"',
	'- button "Create account" [ref=e5] [cursor=pointer]',
].join('\n')

/** Starts the browser on the signup page, snapshotted, and returns the tools and the page. */
async function onSignupPage() {
	const { call } = tools()
	await call('start')
	const page = fake.launches[0]?.page
	if (!page) throw new Error('no launch')
	page.snapshotText = SIGNUP_SNAPSHOT
	await call('navigate', { url: 'http://localhost:5173/signup' })
	page.currentTitle = 'Sign up'
	await call('snapshot')
	return { call, page }
}

const text = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
	result.content.map((block) => block.text ?? '').join('\n')

describe('Claude browser navigation tools', () => {
	test('back, forward and reload report the page they land on', async () => {
		const { call } = tools()
		await call('start')
		expect(await call('back')).toEqual({
			content: [{ type: 'text', text: "There is no page to go back to in this browser's history." }],
			isError: true,
		})
		await call('navigate', { url: 'http://localhost:5173/' })
		await call('navigate', { url: 'http://localhost:5173/signup' })
		expect(text(await call('back'))).toBe('Went back to http://localhost:5173/\nStatus: 200\nTitle: (untitled)')
		expect(text(await call('forward'))).toBe(
			'Went forward to http://localhost:5173/signup\nStatus: 200\nTitle: (untitled)',
		)
		expect((await call('forward')).isError).toBe(true)
		expect(text(await call('reload'))).toBe('Reloaded http://localhost:5173/signup\nStatus: 200\nTitle: (untitled)')
		expect(fake.launches[0]?.page.actions).toEqual(['back', 'back', 'forward', 'forward', 'reload'])
	})

	test('navigate says when the page reported errors while it loaded', async () => {
		const { call } = tools()
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.diagnostics.recordConsole({ level: 'error', text: 'an error from before' })
		page.onGoto = async (url) => {
			page.currentUrl = url
			page.diagnostics.recordNavigation(url)
			page.diagnostics.recordException('TypeError: x is undefined')
			page.diagnostics.recordRequest({
				method: 'GET',
				url: 'http://localhost:5173/api/me',
				resourceType: 'fetch',
				status: 401,
				failure: null,
			})
			return { url, status: 200 }
		}
		expect(text(await call('navigate', { url: 'http://localhost:5173/' }))).toBe(
			[
				'Opened http://localhost:5173/',
				'Status: 200',
				'Title: (untitled)',
				'The page reported 1 console error and 1 failed request; call browser_console or browser_network to read them.',
			].join('\n'),
		)
	})

	test('wait_for waits for text, a URL or a time, and reports a timeout', async () => {
		const { call } = tools()
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		page.currentUrl = 'http://localhost:5173/dashboard'
		expect(text(await call('wait_for', { text: 'Welcome' }))).toBe(
			'"Welcome" is on the page (http://localhost:5173/dashboard).',
		)
		expect(text(await call('wait_for', { url: '/dashboard' }))).toBe(
			'The page is http://localhost:5173/dashboard, which contains "/dashboard".',
		)
		expect(text(await call('wait_for', { ms: 5 }))).toBe(
			'Waited 5 ms. The page is http://localhost:5173/dashboard.',
		)
		expect(page.waits).toEqual([{ text: 'Welcome' }, { url: '/dashboard' }])

		const timeouts: number[] = []
		page.onWaitFor = (_condition, timeoutMs) => {
			timeouts.push(timeoutMs)
			const error = new Error(`locator.waitFor: Timeout ${timeoutMs}ms exceeded.`)
			error.name = 'TimeoutError'
			return Promise.reject(error)
		}
		expect(await call('wait_for', { text: 'Saved', timeoutMs: 2_000 })).toEqual({
			content: [
				{
					type: 'text',
					text: '"Saved" did not appear within 2 s. The page is http://localhost:5173/dashboard; call browser_snapshot to see what it shows.',
				},
			],
			isError: true,
		})
		expect((await call('wait_for', { url: '/settings' })).isError).toBe(true)
		expect(timeouts).toEqual([2_000, 10_000])
	})

	test('wait_for takes exactly one of text, url or ms', async () => {
		const { call } = tools()
		await call('start')
		for (const args of [{}, { text: 'a', ms: 10 }, { url: '/a', text: 'b' }]) {
			const result = await call('wait_for', args)
			expect(result.isError).toBe(true)
			expect(text(result)).toContain('Give exactly one of text, url or ms.')
		}
	})
})

describe('Claude browser console and network tools', () => {
	test('need a running browser', async () => {
		const { call } = tools()
		const notRunning = {
			content: [{ type: 'text', text: 'The task browser is not running. Call browser_start.' }],
			isError: true,
		}
		expect(await call('console')).toEqual(notRunning)
		expect(await call('network')).toEqual(notRunning)
	})

	test('read what the page reported, without taking the page from the user', async () => {
		const { call } = tools()
		await call('start')
		const page = fake.launches[0]?.page
		if (!page) throw new Error('no launch')
		await Effect.runPromise(browser.takeControl(TASK_ID))
		page.diagnostics.recordNavigation('http://localhost:5173/signup')
		page.diagnostics.recordConsole({ level: 'error', text: 'Failed to load resource: 500' })
		page.diagnostics.recordRequest({
			method: 'POST',
			url: 'http://localhost:5173/api/signup',
			resourceType: 'fetch',
			status: 500,
			failure: null,
		})
		page.diagnostics.recordRequest({
			method: 'GET',
			url: 'http://localhost:5173/logo.svg',
			resourceType: 'image',
			status: 200,
			failure: null,
		})

		expect(text(await call('console'))).toBe(
			[
				'Console errors on the current page: 1.',
				'#1 --- loaded http://localhost:5173/signup ---',
				'#2 [error] Failed to load resource: 500',
				'Latest message: #2. Pass since: 2 to read only newer ones.',
			].join('\n'),
		)
		expect(text(await call('console', { since: 2 }))).toBe(
			'Console errors on the current page: 1.\nNo messages after #2.',
		)
		expect(text(await call('network', { failedOnly: true }))).toBe(
			'Failed requests on the current page: 1.\n#1 POST http://localhost:5173/api/signup → 500 (fetch)',
		)
		expect(text(await call('network')).split('\n')).toHaveLength(3)
		// The user kept control throughout.
		expect((await Effect.runPromise(browser.status(TASK_ID))).driver).toEqual({ kind: 'user' })
	})
})

describe('Claude browser acting tools', () => {
	test('click names the element from the snapshot and drives the page as the agent', async () => {
		const { call, page } = await onSignupPage()
		await Effect.runPromise(browser.turnEnded(SESSION_ID))
		expect(await call('click', { ref: 'e5' })).toEqual({
			content: [
				{
					type: 'text',
					text: 'Clicked button "Create account" [ref=e5]\nCall browser_snapshot to see the result.',
				},
			],
		})
		expect(page.acts.at(-1)).toEqual({ type: 'click', ref: 'e5' })
		expect((await Effect.runPromise(browser.status(TASK_ID))).driver).toEqual({ kind: 'agent', agent: 'claude' })
	})

	test('an action reports the page it led to and the errors it caused', async () => {
		const { call, page } = await onSignupPage()
		page.diagnostics.recordConsole({ level: 'error', text: 'an error from before' })
		page.onAct = async () => {
			page.diagnostics.recordException('TypeError: plan is undefined')
			page.currentUrl = 'http://localhost:5173/welcome'
			page.currentTitle = 'Welcome'
			return { element: 'button "Create account"' }
		}
		expect(text(await call('click', { ref: 'e5' }))).toBe(
			[
				'Clicked button "Create account" [ref=e5]',
				'The page is now http://localhost:5173/welcome (Welcome).',
				'The page reported 1 console error; call browser_console to read them.',
				'Refs from earlier snapshots no longer apply; call browser_snapshot to read the new page.',
			].join('\n'),
		)
	})

	test('type, press, select and hover act on the page', async () => {
		const { call, page } = await onSignupPage()
		const after = '\nCall browser_snapshot to see the result.'
		expect(text(await call('type', { ref: 'e3', text: 'a@b.test' }))).toBe(
			`Typed into textbox "Email" [ref=e3]${after}`,
		)
		expect(text(await call('type', { ref: 'e3', text: 'c@d.test', submit: true }))).toBe(
			`Typed into textbox "Email" [ref=e3] and pressed Enter${after}`,
		)
		expect(text(await call('press', { key: 'Escape' }))).toBe(`Pressed Escape${after}`)
		expect(text(await call('select', { ref: 'e7', value: 'Pro' }))).toBe(
			`Selected "Pro" in combobox "Plan" [ref=e7]${after}`,
		)
		expect(text(await call('hover', { ref: 'e5' }))).toBe(`Hovered over button "Create account" [ref=e5]${after}`)
		// A ref the snapshot does not name still works; the result names it by ref.
		expect(text(await call('click', { ref: 'e40' }))).toBe(`Clicked e40${after}`)
		expect(page.acts).toEqual([
			{ type: 'type', ref: 'e3', text: 'a@b.test', submit: false },
			{ type: 'type', ref: 'e3', text: 'c@d.test', submit: true },
			{ type: 'press', key: 'Escape' },
			{ type: 'select', ref: 'e7', value: 'Pro' },
			{ type: 'hover', ref: 'e5' },
			{ type: 'click', ref: 'e40' },
		])
	})

	test('a stale ref asks for a new snapshot; a malformed one is refused before the page', async () => {
		const { call, page } = await onSignupPage()
		page.staleRefs.add('e5')
		expect(await call('click', { ref: 'e5' })).toEqual({
			content: [{ type: 'text', text: 'Element ref e5 is stale. Call browser_snapshot again.' }],
			isError: true,
		})
		const malformed = await call('click', { ref: 'button' })
		expect(malformed.isError).toBe(true)
		expect(text(malformed)).toContain('Refs look like e12')
		expect(page.acts).toEqual([{ type: 'click', ref: 'e5' }])
	})

	test('a failed action is a tool error that says what was being done', async () => {
		const { call, page } = await onSignupPage()
		page.onAct = () => Promise.reject(new Error('locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting'))
		expect(await call('click', { ref: 'e5' })).toEqual({
			content: [{ type: 'text', text: 'Clicking e5 failed: locator.click: Timeout 10000ms exceeded.' }],
			isError: true,
		})
	})

	test('resize changes the viewport within bounds', async () => {
		const { call } = tools()
		await call('start')
		expect(text(await call('resize', { width: 390, height: 844 }))).toBe(
			'Resized the viewport from 1280×800 to 390×844.',
		)
		expect(fake.launches[0]?.page.size).toEqual({ width: 390, height: 844 })
		expect((await call('resize', { width: 10, height: 844 })).isError).toBe(true)
		expect((await call('resize', { width: 390.5, height: 844 })).isError).toBe(true)
	})

	test('evaluate returns the value as JSON, and a thrown error as a tool error', async () => {
		const { call, page } = await onSignupPage()
		page.onEvaluate = async (expression) => {
			if (expression === 'document.title') return 'Sign up'
			if (expression === 'boom()') throw new Error('page.evaluate: ReferenceError: boom is not defined')
			return { user: { id: 7 }, items: [1, 2] }
		}
		expect(text(await call('evaluate', { expression: 'document.title' }))).toBe('"Sign up"')
		expect(text(await call('evaluate', { expression: 'window.state' }))).toBe(
			'{\n  "user": {\n    "id": 7\n  },\n  "items": [\n    1,\n    2\n  ]\n}',
		)
		expect(await call('evaluate', { expression: 'boom()' })).toEqual({
			content: [
				{
					type: 'text',
					text: 'Evaluating the expression failed: page.evaluate: ReferenceError: boom is not defined',
				},
			],
			isError: true,
		})
	})
})

describe('formatEvaluateResult', () => {
	test('reads values as JSON and cuts long ones', () => {
		expect(formatEvaluateResult(undefined)).toBe('undefined')
		expect(formatEvaluateResult(null)).toBe('null')
		expect(formatEvaluateResult(42)).toBe('42')
		const long = formatEvaluateResult('x'.repeat(EVALUATE_RESULT_MAX_CHARS + 10))
		expect(long).toContain(`(result truncated at ${EVALUATE_RESULT_MAX_CHARS} characters)`)
	})
})

describe('normalizeBrowserUrl', () => {
	test.each([
		['localhost:5173', 'http://localhost:5173/'],
		['localhost:5173/signup?x=1', 'http://localhost:5173/signup?x=1'],
		['127.0.0.1:3000', 'http://127.0.0.1:3000/'],
		['https://example.test/a', 'https://example.test/a'],
		['  http://localhost:8080  ', 'http://localhost:8080/'],
		['about:blank', 'about:blank'],
	])('%s opens %s', (input, url) => {
		expect(normalizeBrowserUrl(input)).toEqual({ url })
	})

	test.each([
		'file:///etc/passwd',
		'javascript:alert(1)',
		'chrome://settings',
		'data:text/html,hi',
		'view-source:http://x',
	])('%s is refused', (input) => {
		expect(normalizeBrowserUrl(input)).toHaveProperty('error')
	})
})
