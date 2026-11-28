/**
 * The port between BrowserService and Chromium. The service only sees these small interfaces, so
 * lifecycle tests use a fake launcher and never start a real browser. The Playwright implementation
 * runs one persistent Chromium context per task profile.
 */
import type { BrowserInputEvent } from '@devflow/api-contract/lib/browser'
import type { BrowserContext, Page } from 'playwright-core'

import { ensureChromium, loadPlaywright } from './browser-install'
import { makeInputDispatcher } from './input'
import { type Screencast, type ScreencastFrame, startScreencast } from './screencast'
import { takeAiSnapshot } from './snapshot'

export interface BrowserViewport {
	readonly width: number
	readonly height: number
}

export const DEFAULT_BROWSER_VIEWPORT: BrowserViewport = { width: 1280, height: 800 }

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

/** The one page of a task browser. */
export interface BrowserPage {
	url(): string
	title(): Promise<string>
	goto(url: string, timeoutMs: number, waitUntil?: BrowserWaitUntil): Promise<BrowserNavigation>
	/** History and reload for the user's toolbar; they resolve once the new document commits. */
	goBack(timeoutMs: number): Promise<void>
	goForward(timeoutMs: number): Promise<void>
	reload(timeoutMs: number): Promise<void>
	/** Replays one of the user's inputs from the pane (input.ts). */
	dispatchInput(event: BrowserInputEvent): Promise<void>
	/** An AI snapshot with `[ref=eN]` markers (snapshot.ts). */
	snapshot(timeoutMs: number): Promise<string>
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
	let screencast: { readonly onFrame: (frame: ScreencastFrame) => void; running: Promise<Screencast> } | null = null
	const notify = () => {
		for (const listener of navigationListeners) listener()
	}
	const watch = (target: Page) => {
		target.on('framenavigated', (frame) => {
			if (frame === target.mainFrame()) notify()
		})
		target.on('load', notify)
	}
	watch(first)
	const current = async (): Promise<Page> => {
		if (page.isClosed()) {
			page = await context.newPage()
			watch(page)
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
		goBack: async (timeoutMs) => {
			await (await current()).goBack({ waitUntil: 'commit', timeout: timeoutMs })
		},
		goForward: async (timeoutMs) => {
			await (await current()).goForward({ waitUntil: 'commit', timeout: timeoutMs })
		},
		reload: async (timeoutMs) => {
			await (await current()).reload({ waitUntil: 'commit', timeout: timeoutMs })
		},
		dispatchInput: async (event) => input.dispatch(await current(), event),
		snapshot: async (timeoutMs) => takeAiSnapshot(await current(), timeoutMs),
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
