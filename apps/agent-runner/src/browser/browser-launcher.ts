/**
 * The port between BrowserService and Chromium. The service only sees these small interfaces, so
 * lifecycle tests use a fake launcher and never start a real browser. The Playwright implementation
 * runs one persistent Chromium context per task profile.
 */
import type { BrowserInputEvent } from '@devflow/api-contract/lib/browser'
import type { BrowserContext, Page, PageScreenshotOptions, Request } from 'playwright-core'

import { ensureChromium, loadPlaywright } from './browser-install'
import { makeInputDispatcher } from './input'
import { consoleLevel, PageDiagnostics } from './page-diagnostics'
import { type Screencast, type ScreencastFrame, startScreencast } from './screencast'
import { describeRef, resolveRef, takeAiSnapshot } from './snapshot'

export interface BrowserViewport {
	readonly width: number
	readonly height: number
}

export const DEFAULT_BROWSER_VIEWPORT: BrowserViewport = { width: 1280, height: 800 }

/** The viewports the agent may resize to, and a saved one may restore. */
export const BROWSER_VIEWPORT_LIMITS = { minWidth: 240, maxWidth: 3_840, minHeight: 240, maxHeight: 2_400 } as const

/** A proxy Chromium sends all traffic through, `localhost` included (see launch-args.ts). */
export interface BrowserProxy {
	readonly server: string
	readonly bypass?: string
}

export interface BrowserLaunchOptions {
	readonly proxy: BrowserProxy | null
	readonly viewport: BrowserViewport
	readonly ignoreHTTPSErrors: boolean
}

export interface BrowserNavigation {
	readonly url: string
	/** The main document's HTTP status; null for pages without a response, such as about:blank. */
	readonly status: number | null
}

/**
 * When a navigation counts as done: `load` waits for the page to load, which is what the agent
 * needs before it reads the page; `commit` returns once the new document starts arriving, which is
 * all the user's pane needs, since it watches the page load anyway.
 */
export type BrowserWaitUntil = 'load' | 'commit'

export interface BrowserScreenshotOptions {
	/** The whole page rather than the viewport, cut off at SCREENSHOT_MAX_HEIGHT. */
	readonly fullPage: boolean
	readonly timeoutMs: number
}

export interface BrowserScreenshot {
	readonly jpeg: Uint8Array
	readonly width: number
	readonly height: number
}

/**
 * A full-page screenshot stops this far down. Models scale tall images down until the text is
 * unreadable, and the Claude API refuses images over 8000 px on a side.
 */
export const SCREENSHOT_MAX_HEIGHT = 4_000
/** JPEG quality: small enough for the model's image budget, sharp enough to read text. */
export const SCREENSHOT_QUALITY = 75

/**
 * An agent's action on the page. Refs name elements of the latest snapshot (snapshot.ts); `press`
 * goes to whatever has focus.
 */
export type BrowserPageAction =
	| { readonly type: 'click'; readonly ref: string }
	| { readonly type: 'type'; readonly ref: string; readonly text: string; readonly submit: boolean }
	| { readonly type: 'press'; readonly key: string }
	| { readonly type: 'select'; readonly ref: string; readonly value: string }
	| { readonly type: 'hover'; readonly ref: string }

export interface BrowserActionResult {
	/** How the latest snapshot named the element (`button "Sign up"`), when it names it. */
	readonly element: string | null
	/** After a select: the values now selected. */
	readonly selected?: ReadonlyArray<string>
}

/** What `waitFor` waits for: text shown on the page, or a URL that contains `url`. */
export type BrowserWaitCondition = { readonly text: string } | { readonly url: string }

/** How long an action waits for a navigation it started to load, before reporting anyway. */
export const ACTION_SETTLE_TIMEOUT_MS = 5_000

/** The one page of a task browser. */
export interface BrowserPage {
	url(): string
	title(): Promise<string>
	goto(url: string, timeoutMs: number, waitUntil?: BrowserWaitUntil): Promise<BrowserNavigation>
	/**
	 * History and reload. The user's toolbar waits for `commit` (the default), the agent for `load`.
	 * Back and forward resolve to null when there is no page to go to.
	 */
	goBack(timeoutMs: number, waitUntil?: BrowserWaitUntil): Promise<BrowserNavigation | null>
	goForward(timeoutMs: number, waitUntil?: BrowserWaitUntil): Promise<BrowserNavigation | null>
	reload(timeoutMs: number, waitUntil?: BrowserWaitUntil): Promise<BrowserNavigation | null>
	/**
	 * Clicks, types, presses, selects or hovers for the agent, then waits briefly for a navigation
	 * it started. A ref that resolves to nothing fails at once with an ElementRefError.
	 */
	act(action: BrowserPageAction, timeoutMs: number): Promise<BrowserActionResult>
	/** Resolves once the condition holds; rejects when `timeoutMs` passes first. */
	waitFor(condition: BrowserWaitCondition, timeoutMs: number): Promise<void>
	viewport(): BrowserViewport
	/** Resizes the viewport; the screencast follows. */
	resize(viewport: BrowserViewport): Promise<void>
	/** Evaluates a JavaScript expression in the page; a promise is awaited. */
	evaluate(expression: string): Promise<unknown>
	/** The page's console messages and requests (page-diagnostics.ts). */
	readonly diagnostics: PageDiagnostics
	/** Replays one of the user's inputs from the pane (input.ts). */
	dispatchInput(event: BrowserInputEvent): Promise<void>
	/** An AI snapshot with `[ref=eN]` markers (snapshot.ts). */
	snapshot(timeoutMs: number): Promise<string>
	/** A JPEG of the viewport, or of the page from the top. */
	screenshot(options: BrowserScreenshotOptions): Promise<BrowserScreenshot>
	/**
	 * Streams the page as JPEG frames while it repaints (screencast.ts). One screencast at a time;
	 * it follows the page if the page is reopened.
	 */
	startScreencast(onFrame: (frame: ScreencastFrame) => void): Promise<Screencast>
	/** Calls the listener after each top-level navigation and page load; returns an unsubscribe. */
	onNavigated(listener: () => void): () => void
}

export interface LaunchedBrowser {
	readonly page: BrowserPage
	close(): Promise<void>
	/** Called once when the browser goes away, whether closed or crashed. */
	onClose(listener: () => void): void
}

export interface BrowserLauncher {
	/** Makes Chromium available; the first call downloads it. */
	install(): Promise<void>
	launchPersistentContext(profileDir: string, options: BrowserLaunchOptions): Promise<LaunchedBrowser>
}

/**
 * The context's first page, reopened if something closed it. The task browser has no tabs: a page
 * that opens a popup keeps working in this one. Navigation listeners and the screencast move to a
 * reopened page.
 */
function makePageAdapter(context: BrowserContext, first: Page): BrowserPage {
	let page = first
	const navigationListeners = new Set<() => void>()
	const input = makeInputDispatcher()
	const diagnostics = new PageDiagnostics()
	/** The latest snapshot the agent read, which names the elements its refs point at. */
	let lastSnapshot = ''
	/** Set by resize, so a reopened page keeps the agent's size. */
	let resized: BrowserViewport | null = null
	let screencast: { readonly onFrame: (frame: ScreencastFrame) => void; running: Promise<Screencast> } | null = null
	const notify = () => {
		for (const listener of navigationListeners) listener()
	}
	const watch = (target: Page) => {
		target.on('framenavigated', (frame) => {
			if (frame === target.mainFrame()) notify()
		})
		target.on('load', notify)
		watchDiagnostics(target, diagnostics)
	}
	watch(first)
	const current = async (): Promise<Page> => {
		if (page.isClosed()) {
			page = await context.newPage()
			watch(page)
			if (resized !== null) await page.setViewportSize(resized)
			if (screencast !== null) {
				const running = startScreencast(page, screencast.onFrame)
				// A reopened page that cannot screencast just shows no frames; stop() ignores the failure.
				running.catch(() => undefined)
				screencast.running = running
			}
			notify()
		}
		return page
	}
	return {
		url: () => page.url(),
		title: async () => (await current()).title(),
		goto: async (url, timeoutMs, waitUntil = 'load') => {
			const target = await current()
			const response = await target.goto(url, { waitUntil, timeout: timeoutMs })
			return { url: target.url(), status: response?.status() ?? null }
		},
		goBack: async (timeoutMs, waitUntil = 'commit') => {
			const target = await current()
			const response = await target.goBack({ waitUntil, timeout: timeoutMs })
			return response === null ? null : { url: target.url(), status: response.status() }
		},
		goForward: async (timeoutMs, waitUntil = 'commit') => {
			const target = await current()
			const response = await target.goForward({ waitUntil, timeout: timeoutMs })
			return response === null ? null : { url: target.url(), status: response.status() }
		},
		reload: async (timeoutMs, waitUntil = 'commit') => {
			const target = await current()
			const response = await target.reload({ waitUntil, timeout: timeoutMs })
			return { url: target.url(), status: response?.status() ?? null }
		},
		act: async (action, timeoutMs) => {
			const target = await current()
			const result = await perform(target, action, timeoutMs, lastSnapshot)
			// A click that submits a form or follows a link: report the page it led to.
			await target.waitForLoadState('load', { timeout: ACTION_SETTLE_TIMEOUT_MS }).catch(() => undefined)
			return result
		},
		waitFor: async (condition, timeoutMs) => {
			const target = await current()
			if ('text' in condition) {
				await target.getByText(condition.text).first().waitFor({ state: 'visible', timeout: timeoutMs })
				return
			}
			await target.waitForURL((url) => url.href.includes(condition.url), { timeout: timeoutMs })
		},
		viewport: () => resized ?? page.viewportSize() ?? DEFAULT_BROWSER_VIEWPORT,
		resize: async (viewport) => {
			await (await current()).setViewportSize(viewport)
			resized = viewport
		},
		// A string, so it runs as written; Playwright awaits a promise it evaluates to.
		evaluate: async (expression) => (await current()).evaluate(expression),
		diagnostics,
		dispatchInput: async (event) => input.dispatch(await current(), event),
		snapshot: async (timeoutMs) => {
			lastSnapshot = await takeAiSnapshot(await current(), timeoutMs)
			return lastSnapshot
		},
		screenshot: async ({ fullPage, timeoutMs }) => {
			const target = await current()
			const viewport = target.viewportSize() ?? DEFAULT_BROWSER_VIEWPORT
			let size = { width: viewport.width, height: viewport.height }
			if (fullPage) {
				// A string, since the daemon has no DOM types; it runs in the page.
				const height = Number(
					await target.evaluate(
						'Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)',
					),
				)
				size = { width: viewport.width, height: Math.min(Math.max(height || 1, 1), SCREENSHOT_MAX_HEIGHT) }
			}
			const screenshotOptions: PageScreenshotOptions = {
				type: 'jpeg',
				quality: SCREENSHOT_QUALITY,
				timeout: timeoutMs,
			}
			if (fullPage) {
				// A clip past the viewport needs fullPage; the clip keeps very tall pages in bounds.
				screenshotOptions.fullPage = true
				screenshotOptions.clip = { x: 0, y: 0, width: size.width, height: size.height }
			}
			const jpeg = await target.screenshot(screenshotOptions)
			return { jpeg: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength), ...size }
		},
		startScreencast: async (onFrame) => {
			const entry = { onFrame, running: startScreencast(await current(), onFrame) }
			screencast = entry
			try {
				await entry.running
			} catch (error) {
				if (screencast === entry) screencast = null
				throw error
			}
			return {
				stop: async () => {
					if (screencast === entry) screencast = null
					await (await entry.running.catch(() => null))?.stop()
				},
			}
		},
		onNavigated: (listener) => {
			navigationListeners.add(listener)
			return () => navigationListeners.delete(listener)
		},
	}
}

/** One agent action on the page; refs are checked before the action waits on them. */
async function perform(
	target: Page,
	action: BrowserPageAction,
	timeoutMs: number,
	snapshot: string,
): Promise<BrowserActionResult> {
	if (action.type === 'press') {
		await target.keyboard.press(action.key)
		return { element: null }
	}
	const locator = await resolveRef(target, action.ref)
	const element = describeRef(snapshot, action.ref)
	switch (action.type) {
		case 'click':
			await locator.click({ timeout: timeoutMs })
			return { element }
		case 'hover':
			await locator.hover({ timeout: timeoutMs })
			return { element }
		case 'type':
			await locator.fill(action.text, { timeout: timeoutMs })
			if (action.submit) await locator.press('Enter', { timeout: timeoutMs })
			return { element }
		case 'select': {
			const selected = await locator.selectOption(action.value, { timeout: timeoutMs })
			return { element, selected }
		}
	}
}

/**
 * Feeds the page's console messages, uncaught exceptions and finished requests into its
 * diagnostics. A main-frame navigation request marks a new page, before its own request counts.
 */
function watchDiagnostics(target: Page, diagnostics: PageDiagnostics) {
	const statuses = new WeakMap<Request, number>()
	const isNewDocument = (request: Request) => {
		try {
			return request.isNavigationRequest() && request.frame() === target.mainFrame()
		} catch {
			// Requests a service worker makes have no frame.
			return false
		}
	}
	const record = (request: Request, failure: string | null) => {
		diagnostics.recordRequest({
			method: request.method(),
			url: request.url(),
			resourceType: request.resourceType(),
			status: statuses.get(request) ?? null,
			failure,
		})
	}
	target.on('console', (message) => {
		const { url, lineNumber } = message.location()
		diagnostics.recordConsole({
			level: consoleLevel(message.type()),
			text: message.text(),
			location: url ? `${url}:${lineNumber + 1}` : null,
		})
	})
	target.on('pageerror', (error) => {
		// The stack starts with the message; its first frames are enough to find the code.
		const stack = error.stack?.split('\n').slice(0, 6).join('\n')
		diagnostics.recordException(stack || `${error.name}: ${error.message}`)
	})
	target.on('request', (request) => {
		if (isNewDocument(request)) diagnostics.recordNavigation(request.url())
	})
	target.on('response', (response) => {
		statuses.set(response.request(), response.status())
	})
	target.on('requestfinished', (request) => record(request, null))
	target.on('requestfailed', (request) => record(request, request.failure()?.errorText ?? 'failed'))
}

const closeAndRethrow =
	(context: BrowserContext) =>
	async (error: unknown): Promise<never> => {
		await context.close().catch(() => undefined)
		throw error
	}

export function makePlaywrightLauncher(browsersPath: string): BrowserLauncher {
	let executablePath: string | undefined
	const install = async () => {
		executablePath = await ensureChromium(browsersPath)
	}
	return {
		install,
		launchPersistentContext: async (profileDir, options) => {
			if (!executablePath) await install()
			const { chromium } = await loadPlaywright(browsersPath)
			const context = await chromium.launchPersistentContext(profileDir, {
				executablePath,
				headless: true,
				viewport: options.viewport,
				ignoreHTTPSErrors: options.ignoreHTTPSErrors,
				proxy: options.proxy ?? undefined,
			})
			const first = context.pages()[0] ?? (await context.newPage().catch(closeAndRethrow(context)))
			return {
				page: makePageAdapter(context, first),
				close: () => context.close(),
				onClose: (listener) => {
					context.once('close', () => listener())
				},
			}
		},
	}
}
