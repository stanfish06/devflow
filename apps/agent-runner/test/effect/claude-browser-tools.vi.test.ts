import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Exit, Scope } from 'effect'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { createBrowserMcpServer, createClaudeBrowserTools } from '@/agents/claudecode/mcp/browser-server'
import { BROWSER_TOOLS, type BrowserToolContext, normalizeBrowserUrl } from '@/browser/browser-tools'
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
	test('registers start, stop, status, navigate, snapshot and screenshot', () => {
		const names = ['start', 'stop', 'status', 'navigate', 'snapshot', 'screenshot']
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
