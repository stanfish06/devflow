/**
 * The task browser against a real Chromium. Opt in with DEVFLOW_RUN_BROWSER_TESTS=1: the first run
 * downloads Chromium (about 200 MB) into DEVFLOW_HOME/browsers, the daemon's own location, so later
 * runs and the daemon reuse it. On Linux, Chromium also needs its system libraries (libnss3,
 * libatk, libgbm, ...), which `bunx playwright install-deps chromium` installs.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { Effect, Exit, Scope } from 'effect'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { makePlaywrightLauncher } from '../../src/browser/browser-launcher'
import { browsersDir, devflowHome } from '../../src/browser/browser-paths'
import { BROWSER_TOOLS, type BrowserToolContext, type BrowserToolName } from '../../src/browser/browser-tools'
import { makeBrowserService } from '../../src/effects/services/browser/browser.layer'
import type { BrowserService } from '../../src/effects/services/browser/browser.service'

const ENABLED = process.env.DEVFLOW_RUN_BROWSER_TESTS === '1'
const BROWSERS_PATH = browsersDir(devflowHome())
const TASK_ID = '0196a7b2-5c1e-7000-8000-0000000b0b0b'
const CONTEXT: BrowserToolContext = { taskId: TASK_ID, sessionId: 'integration-session', agent: 'claude' }

const SIGNUP_PAGE = `<!doctype html>
<html><head><title>Sign up</title></head>
<body>
	<h1>Create your account</h1>
	<form><label>Email <input name="email" type="email"></label><button type="submit">Sign up</button></form>
	<a href="/about">About us</a>
</body></html>`

function startStaticServer(): Promise<Server> {
	const server = createServer((request, response) => {
		if (request.url === '/whoami') {
			response.writeHead(200, { 'content-type': 'text/html' })
			response.end(`<title>Who</title><p>cookie: ${request.headers.cookie ?? 'none'}</p>`)
			return
		}
		response.writeHead(200, {
			'content-type': 'text/html',
			// Persistent, so it survives a restart only if the profile does.
			'set-cookie': 'devflow_session=kept; Max-Age=3600; Path=/',
		})
		response.end(SIGNUP_PAGE)
	})
	return new Promise((resolveServer) => server.listen(0, '127.0.0.1', () => resolveServer(server)))
}

describe.skipIf(!ENABLED)('task browser with real Chromium', () => {
	let server: Server
	let origin: string
	let home: string
	let scope: Scope.Closeable
	let browser: BrowserService['Service']

	const call = async (name: BrowserToolName, args: Record<string, unknown> = {}) => {
		const tool = BROWSER_TOOLS.find((candidate) => candidate.name === name)
		if (!tool) throw new Error(`no tool ${name}`)
		return Effect.runPromise(tool.execute(browser, CONTEXT, args))
	}

	beforeAll(async () => {
		server = await startStaticServer()
		origin = `http://localhost:${(server.address() as AddressInfo).port}`
		home = await mkdtemp(join(tmpdir(), 'browser-integration-'))
		scope = Scope.makeUnsafe()
		browser = await Effect.runPromise(
			makeBrowserService({
				launcher: makePlaywrightLauncher(BROWSERS_PATH),
				home,
				taskSandbox: () => Effect.succeed('none' as const),
			}).pipe(Scope.provide(scope)),
		)
	}, 600_000)

	afterAll(async () => {
		await Effect.runPromise(Scope.close(scope, Exit.void))
		await new Promise((resolveClose) => server.close(resolveClose))
		await rm(home, { recursive: true, force: true })
	})

	test('starts, opens a local page, snapshots it with refs, and stops', async () => {
		const started = await call('start')
		expect(started).toEqual({
			isError: false,
			text: 'The task browser is running.\nURL: about:blank\nTitle: (untitled)',
		})

		const opened = await call('navigate', { url: `${origin}/signup` })
		expect(opened).toEqual({
			isError: false,
			text: `Opened ${origin}/signup\nStatus: 200\nTitle: Sign up`,
		})

		const snapshot = await call('snapshot')
		expect(snapshot.isError).toBe(false)
		expect(snapshot.text).toContain(`URL: ${origin}/signup`)
		expect(snapshot.text).toMatch(/heading "Create your account" \[level=1\] \[ref=e\d+\]/)
		expect(snapshot.text).toMatch(/textbox "Email" \[ref=e\d+\]/)
		expect(snapshot.text).toMatch(/button "Sign up" \[ref=e\d+\]/)
		expect(snapshot.text).toMatch(/link "About us" \[ref=e\d+\]/)

		expect(await call('status')).toEqual({
			isError: false,
			text: `The task browser is running.\nURL: ${origin}/signup\nTitle: Sign up`,
		})

		expect(await call('stop')).toEqual({ isError: false, text: 'The task browser is stopped.' })
		expect(await Effect.runPromise(browser.status(TASK_ID))).toEqual({ state: 'stopped' })
	}, 600_000)

	test('the profile keeps cookies across a stop and start', async () => {
		await call('start')
		await call('navigate', { url: `${origin}/signup` })
		await call('stop')

		await call('start')
		await call('navigate', { url: `${origin}/whoami` })
		const snapshot = await call('snapshot')
		expect(snapshot.text).toContain('cookie: devflow_session=kept')
		await call('stop')
	}, 120_000)

	test('a refused connection is a tool error with a hint', async () => {
		const closed = await startStaticServer()
		const port = (closed.address() as AddressInfo).port
		await new Promise((resolveClose) => closed.close(resolveClose))

		await call('start')
		const result = await call('navigate', { url: `http://localhost:${port}/` })
		expect(result.isError).toBe(true)
		expect(result.text).toContain('ERR_CONNECTION_REFUSED')
		expect(result.text).toContain('Is the dev server running?')
		await call('stop')
	}, 120_000)

	test('the Playwright launcher works under Bun, the daemon runtime', async () => {
		const profile = join(home, 'bun-profile')
		const { stdout } = await promisify(execFile)(
			'bun',
			[
				resolve(import.meta.dirname, 'helpers/drive-browser-under-bun.ts'),
				BROWSERS_PATH,
				profile,
				`${origin}/signup`,
			],
			{ cwd: resolve(import.meta.dirname, '../..'), timeout: 120_000 },
		)
		const result = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
			runtime: string
			navigation: { url: string; status: number | null }
			title: string
			snapshot: string
		}
		expect(result.runtime).toBe('bun')
		expect(result.navigation).toEqual({ url: `${origin}/signup`, status: 200 })
		expect(result.title).toBe('Sign up')
		expect(result.snapshot).toMatch(/button "Sign up" \[ref=e\d+\]/)
	}, 180_000)
})
