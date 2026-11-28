/**
 * The task browser against a real Chromium. Opt in with DEVFLOW_RUN_BROWSER_TESTS=1: the first run
 * downloads Chromium (about 200 MB) into DEVFLOW_HOME/browsers, the daemon's own location, so later
 * runs and the daemon reuse it. On Linux, Chromium also needs its system libraries (libnss3,
 * libatk, libgbm, ...), which `bunx playwright install-deps chromium` installs.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { Effect, Exit, Fiber, Scope, Stream } from 'effect'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { makePlaywrightLauncher } from '../../src/browser/browser-launcher'
import { browsersDir, devflowHome } from '../../src/browser/browser-paths'
import { BROWSER_TOOLS, type BrowserToolContext, type BrowserToolName } from '../../src/browser/browser-tools'
import { makeNetworkBridge, type NetworkBridge } from '../../src/browser/network-bridge'
import { createScreenshotStore } from '../../src/browser/screenshot-store'
import { DockerDialError } from '../../src/devflow/docker-sandbox'
import { makeBrowserService } from '../../src/effects/services/browser/browser.layer'
import type { BrowserService } from '../../src/effects/services/browser/browser.service'

const ENABLED = process.env.DEVFLOW_RUN_BROWSER_TESTS === '1'
const BROWSERS_PATH = browsersDir(devflowHome())
const TASK_ID = '0196a7b2-5c1e-7000-8000-0000000b0b0b'
const CONTEXT: BrowserToolContext = { taskId: TASK_ID, sessionId: 'integration-session', agent: 'claude' }
const DOCKER_TASK_ID = '0196a7b2-5c1e-7000-8000-0000000d0c0e'
const DOCKER_CONTEXT: BrowserToolContext = { ...CONTEXT, taskId: DOCKER_TASK_ID }
/** The "container's" dev server port. The proxy carries it, so what listens there on the host does not matter. */
const SANDBOX_PORT = 5174

/**
 * The real bridge for a fake Docker sandbox: each connection is dialed by a stand-in for
 * `docker exec`, which serves SANDBOX_PORT from `realPort` and refuses every other port.
 */
function fakeDockerBridge(realPort: () => number, dialed: string[]): NetworkBridge {
	return makeNetworkBridge({
		socksForward: () => Promise.reject(new Error('no VMs here')),
		liveAgentContainer: async () => 'container-1',
		execDial: (_container, host, port) =>
			new Promise((resolveDial, reject) => {
				dialed.push(`${host}:${port}`)
				if (port !== SANDBOX_PORT) {
					reject(new DockerDialError('refused in the container', 'ECONNREFUSED'))
					return
				}
				const socket = connect(realPort(), '127.0.0.1')
				socket.once('connect', () => resolveDial(socket))
				socket.once('error', reject)
			}),
	})
}

const SIGNUP_PAGE = `<!doctype html>
<html><head><title>Sign up</title></head>
<body>
	<h1>Create your account</h1>
	<form><label>Email <input name="email" type="email"></label><button type="submit">Sign up</button></form>
	<a href="/about">About us</a>
</body></html>`

/** A form whose page logs an error and makes a failing request and a missing image as it loads. */
const FORM_PAGE = `<!doctype html>
<html><head><title>Join</title></head>
<body>
	<h1>Join the beta</h1>
	<form action="/welcome" method="get">
		<label>Email <input name="email" type="email"></label>
		<label>Plan <select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
		<button type="submit">Join</button>
	</form>
	<a href="/about" title="Read about us">About us</a>
	<img src="/missing.png" alt="logo">
	<script>
		console.error('boom on load')
		console.warn('careful')
		fetch('/api/fail').catch(() => undefined)
	</script>
</body></html>`

function startStaticServer(): Promise<Server> {
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? '/', 'http://localhost')
		if (url.pathname === '/form') {
			response.writeHead(200, { 'content-type': 'text/html' })
			response.end(FORM_PAGE)
			return
		}
		if (url.pathname === '/welcome') {
			response.writeHead(200, { 'content-type': 'text/html' })
			const who = `${url.searchParams.get('email')} (${url.searchParams.get('plan')})`
			response.end(
				`<title>Welcome</title><p id="who"></p><script>setTimeout(() => { document.getElementById('who').textContent = 'Welcome ' + ${JSON.stringify(who)} }, 300)</script>`,
			)
			return
		}
		if (url.pathname === '/hang') {
			// Never answers: a navigation here is in flight until something gives.
			return
		}
		if (url.pathname === '/api/fail') {
			response.writeHead(500, { 'content-type': 'application/json' })
			response.end('{"error":"nope"}')
			return
		}
		if (url.pathname === '/missing.png') {
			response.writeHead(404)
			response.end()
			return
		}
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

	const dialed: string[] = []

	const call = async (name: BrowserToolName, args: Record<string, unknown> = {}, context = CONTEXT) => {
		const tool = BROWSER_TOOLS.find((candidate) => candidate.name === name)
		if (!tool) throw new Error(`no tool ${name}`)
		return Effect.runPromise(tool.execute(browser, context, args))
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
				taskSandbox: (taskId) => Effect.succeed(taskId === DOCKER_TASK_ID ? 'docker' : 'none'),
				bridge: fakeDockerBridge(() => (server.address() as AddressInfo).port, dialed),
			}).pipe(Scope.provide(scope)),
		)
	}, 600_000)

	afterAll(async () => {
		await Effect.runPromise(Scope.close(scope, Exit.void))
		server.closeAllConnections()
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

	test('streams JPEG frames and the new page to the relay while the page changes', async () => {
		const events: BrowserEvent[] = []
		const collector = Effect.runFork(
			browser.events.pipe(Stream.runForEach((event) => Effect.sync(() => events.push(event)))),
		)
		await new Promise((resolveWait) => setTimeout(resolveWait, 50))
		await call('start')
		await call('navigate', { url: `${origin}/signup` })
		const deadline = Date.now() + 15_000
		while (Date.now() < deadline && !events.some((event) => event.type === 'frame')) {
			await new Promise((resolveWait) => setTimeout(resolveWait, 100))
		}
		await call('stop')
		await Effect.runPromise(Fiber.interrupt(collector))

		const frames = events.flatMap((event) => (event.type === 'frame' ? [event] : []))
		expect(frames.length).toBeGreaterThan(0)
		const first = frames[0]
		expect(Buffer.from(first?.jpegBase64 ?? '', 'base64').subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
		expect({ width: first?.width, height: first?.height }).toEqual({ width: 1280, height: 800 })
		// Numbered per task for the daemon's life, so they keep rising across the earlier tests' runs.
		expect(frames.map((frame) => frame.seq)).toEqual(frames.map((_, index) => (first?.seq ?? 0) + index))
		const statuses = events.flatMap((event) => (event.type === 'status' ? [event.status] : []))
		expect(statuses[0]).toEqual({ state: 'starting' })
		// The navigation ran under the agent's lease, so its status names the agent as the driver.
		expect(statuses).toContainEqual({
			state: 'running',
			url: `${origin}/signup`,
			title: 'Sign up',
			driver: { kind: 'agent', agent: 'claude' },
			diagnostics: { consoleErrors: 0, failedRequests: 0 },
		})
		expect(statuses.at(-1)).toEqual({ state: 'stopped' })
	}, 120_000)

	test('fills and submits a form with refs, and reads the console and network', async () => {
		const refOf = (snapshot: string, pattern: RegExp) => {
			const ref = snapshot.match(pattern)?.[1]
			if (!ref) throw new Error(`no ${pattern} in\n${snapshot}`)
			return ref
		}
		await call('start')
		const opened = await call('navigate', { url: `${origin}/form` })
		expect(opened.isError).toBe(false)
		expect(opened.text).toContain(`Opened ${origin}/form`)

		// The script's fetch finishes after the load event, so wait for it to be counted.
		const deadline = Date.now() + 10_000
		while (Date.now() < deadline) {
			const counts = (await Effect.runPromise(browser.status(TASK_ID))).diagnostics
			if ((counts?.failedRequests ?? 0) >= 2) break
			await new Promise((resolveWait) => setTimeout(resolveWait, 100))
		}
		const diagnostics = (await Effect.runPromise(browser.status(TASK_ID))).diagnostics
		expect(diagnostics?.failedRequests).toBe(2)
		// Chromium logs each failed resource as a console error too, besides the page's own.
		expect(diagnostics?.consoleErrors).toBeGreaterThanOrEqual(1)

		const consoleResult = await call('console')
		expect(consoleResult.text).toContain(`--- loaded ${origin}/form ---`)
		expect(consoleResult.text).toMatch(/\[error\] boom on load \(http:\/\/localhost:\d+\/form:\d+\)/)
		expect(consoleResult.text).toContain('[warning] careful')
		const network = await call('network', { failedOnly: true })
		expect(network.text).toContain(`GET ${origin}/api/fail → 500 (fetch)`)
		expect(network.text).toContain(`GET ${origin}/missing.png → 404 (image)`)
		expect(network.text).not.toContain(`${origin}/form →`)
		expect((await call('network')).text).toContain(`GET ${origin}/form → 200 (document)`)

		const snapshot = (await call('snapshot')).text
		const email = refOf(snapshot, /textbox "Email" \[ref=((?:f\d+)?e\d+)\]/)
		const plan = refOf(snapshot, /combobox "Plan" \[ref=((?:f\d+)?e\d+)\]/)
		const join = refOf(snapshot, /button "Join" \[ref=((?:f\d+)?e\d+)\]/)
		const about = refOf(snapshot, /link "About us" \[ref=((?:f\d+)?e\d+)\]/)

		expect(await call('type', { ref: email, text: 'a@b.test' })).toEqual({
			isError: false,
			text: `Typed into textbox "Email" [ref=${email}]\nCall browser_snapshot to see the result.`,
		})
		expect((await call('select', { ref: plan, value: 'Pro' })).text).toMatch(
			new RegExp(`^Selected "pro" in combobox "Plan" \\[ref=${plan}\\]`),
		)
		expect((await call('hover', { ref: about })).text).toMatch(/^Hovered over link "About us"/)
		expect((await call('evaluate', { expression: 'document.querySelector("select").value' })).text).toBe('"pro"')

		const clicked = await call('click', { ref: join })
		expect(clicked.isError).toBe(false)
		expect(clicked.text).toContain(`Clicked button "Join" [ref=${join}]`)
		expect(clicked.text).toContain(`The page is now ${origin}/welcome?email=a%40b.test&plan=pro (Welcome).`)
		expect(clicked.text).toContain('Refs from earlier snapshots no longer apply')

		expect(await call('wait_for', { text: 'Welcome a@b.test (pro)' })).toEqual({
			isError: false,
			text: `"Welcome a@b.test (pro)" is on the page (${origin}/welcome?email=a%40b.test&plan=pro).`,
		})
		const missing = await call('wait_for', { text: 'Never shown', timeoutMs: 300 })
		expect(missing.isError).toBe(true)
		expect(missing.text).toContain('"Never shown" did not appear within 0.3 s.')

		// The form's refs went with its page.
		expect(await call('click', { ref: join })).toEqual({
			isError: true,
			text: `Element ref ${join} is stale. Call browser_snapshot again.`,
		})

		expect((await call('back')).text).toContain(`Went back to ${origin}/form`)
		expect((await call('forward')).text).toContain(`Went forward to ${origin}/welcome`)
		expect((await call('reload')).text).toContain(`Reloaded ${origin}/welcome`)

		await call('navigate', { url: `${origin}/form` })
		const again = (await call('snapshot')).text
		const field = refOf(again, /textbox "Email" \[ref=((?:f\d+)?e\d+)\]/)
		await call('click', { ref: field })
		expect((await call('press', { key: 'x' })).text).toBe('Pressed x\nCall browser_snapshot to see the result.')
		expect((await call('evaluate', { expression: 'document.querySelector("input").value' })).text).toBe('"x"')

		expect((await call('resize', { width: 390, height: 844 })).text).toBe(
			'Resized the viewport from 1280×800 to 390×844.',
		)
		expect(
			(
				await call('evaluate', {
					expression:
						'(async () => { await new Promise((r) => setTimeout(r, 10)); return [innerWidth, innerHeight] })()',
				})
			).text,
		).toBe('[\n  390,\n  844\n]')
		const thrown = await call('evaluate', { expression: 'missingFunction()' })
		expect(thrown.isError).toBe(true)
		expect(thrown.text).toContain('missingFunction is not defined')
		await call('stop')
	}, 120_000)

	test('takes viewport and full-page JPEG screenshots and keeps them as task artifacts', async () => {
		const artifacts = join(home, 'artifacts')
		const screenshots = createScreenshotStore({
			uploader: null,
			taskSlug: () => 'signup-form',
			storagePath: (taskId) => join(artifacts, taskId),
		})
		const context = { ...CONTEXT, screenshots }
		await call('start', {}, context)
		// A start reopens the size an earlier test left; these sizes are the default viewport's.
		await call('resize', { width: 1280, height: 800 }, context)
		await call('navigate', { url: `${origin}/signup` }, context)

		const viewport = await call('screenshot', {}, context)
		expect(viewport.isError).toBe(false)
		expect(viewport.text).toBe(`Screenshot of ${origin}/signup (1280×800)`)
		expect(viewport.image?.artifactPath).toBe('.devflow/tasks/signup-form/browser/ession/001-signup.jpg')
		const jpeg = Buffer.from(viewport.image?.jpegBase64 ?? '', 'base64')
		expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
		expect(await readFile(join(artifacts, TASK_ID, 'browser/ession/001-signup.jpg'))).toEqual(jpeg)

		const full = await call('screenshot', { fullPage: true }, context)
		expect(full.isError).toBe(false)
		// The page is shorter than the viewport, so the full page is one viewport tall.
		expect(full.text).toMatch(new RegExp(`^Screenshot of ${origin}/signup \\(1280×\\d+, full page\\)$`))
		expect(full.image?.artifactPath).toBe('.devflow/tasks/signup-form/browser/ession/002-signup.jpg')
		await call('stop', {}, context)
	}, 120_000)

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

	test("a sandboxed task's localhost goes through the SOCKS bridge into the sandbox", async () => {
		dialed.length = 0
		await call('start', {}, DOCKER_CONTEXT)
		const opened = await call('navigate', { url: `http://localhost:${SANDBOX_PORT}/signup` }, DOCKER_CONTEXT)
		expect(opened).toEqual({
			isError: false,
			text: `Opened http://localhost:${SANDBOX_PORT}/signup\nStatus: 200\nTitle: Sign up`,
		})
		// Chromium sent localhost to the proxy instead of connecting itself, and the host name
		// reached the sandbox unresolved.
		expect(dialed).toContain(`localhost:${SANDBOX_PORT}`)

		const refused = await call('navigate', { url: 'http://localhost:5173/' }, DOCKER_CONTEXT)
		expect(refused.isError).toBe(true)
		expect(dialed).toContain('localhost:5173')
		expect(refused.text).toContain('Is the dev server running?')
		await call('stop', {}, DOCKER_CONTEXT)
	}, 120_000)

	test('a Chromium that dies reads as crashed, fails the call in flight, and restart reopens its page', async () => {
		await call('start')
		await call('resize', { width: 1024, height: 700 })
		await call('navigate', { url: `${origin}/signup` })
		const profile = join(home, 'browser', TASK_ID, 'profile')
		const inFlight = call('navigate', { url: `${origin}/hang` })
		await new Promise((resolveWait) => setTimeout(resolveWait, 300))
		// Kill Chromium as the OOM killer would: no chance to close cleanly.
		await promisify(execFile)('pkill', ['-KILL', '-f', `user-data-dir=${profile}`])
		const crashedText =
			'The task browser crashed. Call browser_restart to start it again on the same profile and page.'
		expect(await inFlight).toEqual({ isError: true, text: crashedText })
		expect(await Effect.runPromise(browser.status(TASK_ID))).toEqual({
			state: 'crashed',
			error: 'Chromium exited unexpectedly.',
		})
		expect(await call('snapshot')).toEqual({ isError: true, text: crashedText })

		const restarted = await call('restart')
		expect(restarted).toEqual({
			isError: false,
			text: `The task browser restarted and is running.\nURL: ${origin}/signup\nTitle: Sign up`,
		})
		// A restart of a running browser closes it cleanly, so its cookies are kept too.
		await call('restart')
		const who = await call('navigate', { url: `${origin}/whoami` })
		expect(who.isError).toBe(false)
		expect((await call('snapshot')).text).toContain('cookie: devflow_session=kept')
		await call('stop')
		expect(JSON.parse(await readFile(join(home, 'browser', TASK_ID, 'state.json'), 'utf8'))).toEqual({
			lastUrl: `${origin}/whoami`,
			viewport: { width: 1024, height: 700 },
		})
	}, 180_000)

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
