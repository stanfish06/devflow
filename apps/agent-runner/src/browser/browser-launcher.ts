/**
 * The port between BrowserService and Chromium. The service only sees these small interfaces, so
 * lifecycle tests use a fake launcher and never start a real browser. The Playwright implementation
 * runs one persistent Chromium context per task profile.
 */
import type { BrowserContext, Page } from 'playwright-core'

import { ensureChromium, loadPlaywright } from './browser-install'
import { takeAiSnapshot } from './snapshot'

export interface BrowserViewport {
	readonly width: number
	readonly height: number
}

export const DEFAULT_BROWSER_VIEWPORT: BrowserViewport = { width: 1280, height: 800 }

/** A proxy Chromium sends all traffic through, `localhost` included (see network-bridge.ts). */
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

/** The one page of a task browser. */
export interface BrowserPage {
	url(): string
	title(): Promise<string>
	goto(url: string, timeoutMs: number): Promise<BrowserNavigation>
	/** An AI snapshot with `[ref=eN]` markers (snapshot.ts). */
	snapshot(timeoutMs: number): Promise<string>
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
 * that opens a popup keeps working in this one.
 */
function makePageAdapter(context: BrowserContext, first: Page): BrowserPage {
	let page = first
	const current = async (): Promise<Page> => {
		if (page.isClosed()) page = await context.newPage()
		return page
	}
	return {
		url: () => page.url(),
		title: async () => (await current()).title(),
		goto: async (url, timeoutMs) => {
			const target = await current()
			const response = await target.goto(url, { waitUntil: 'load', timeout: timeoutMs })
			return { url: target.url(), status: response?.status() ?? null }
		},
		snapshot: async (timeoutMs) => takeAiSnapshot(await current(), timeoutMs),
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
