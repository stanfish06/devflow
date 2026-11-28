import { Effect, Layer } from 'effect'

import type {
	BrowserLaunchOptions,
	BrowserLauncher,
	BrowserNavigation,
	BrowserPage,
	LaunchedBrowser,
} from '@/browser/browser-launcher'
import { BrowserService } from '@/effects/services/browser/browser.service'

/** BrowserService for session tests that never turn the agent browser on. */
export function makeUnusedBrowserService() {
	return Layer.succeed(
		BrowserService,
		BrowserService.of({
			start: () => Effect.die('unused BrowserService.start'),
			stop: () => Effect.die('unused BrowserService.stop'),
			status: () => Effect.die('unused BrowserService.status'),
			page: () => Effect.die('unused BrowserService.page'),
			stopAll: Effect.void,
		}),
	)
}

/** A page that records navigations and answers snapshots from a script. */
export class FakeBrowserPage implements BrowserPage {
	currentUrl = 'about:blank'
	currentTitle = ''
	snapshotText = '- generic [ref=e1]'
	readonly visited: string[] = []
	/** Replaces the default navigation, for errors and redirects. */
	onGoto: ((url: string) => Promise<BrowserNavigation>) | undefined

	url() {
		return this.currentUrl
	}

	title() {
		return Promise.resolve(this.currentTitle)
	}

	async goto(url: string) {
		this.visited.push(url)
		if (this.onGoto) return this.onGoto(url)
		this.currentUrl = url
		return { url, status: 200 }
	}

	snapshot() {
		return Promise.resolve(this.snapshotText)
	}
}

export interface FakeLaunch {
	readonly profileDir: string
	readonly options: BrowserLaunchOptions
	readonly page: FakeBrowserPage
	closed: boolean
	/** Simulates Chromium exiting on its own. */
	crash(): void
}

/** A launcher that never starts Chromium; each launch is recorded with its page. */
export function makeFakeBrowserLauncher() {
	const launches: FakeLaunch[] = []
	let installs = 0
	let failNextLaunch: Error | undefined
	const launcher: BrowserLauncher = {
		install: async () => {
			installs += 1
		},
		launchPersistentContext: async (profileDir, options) => {
			if (failNextLaunch) {
				const error = failNextLaunch
				failNextLaunch = undefined
				throw error
			}
			const listeners: Array<() => void> = []
			const fire = () => {
				for (const listener of listeners.splice(0)) listener()
			}
			const launch: FakeLaunch = {
				profileDir,
				options,
				page: new FakeBrowserPage(),
				closed: false,
				crash: () => {
					launch.closed = true
					fire()
				},
			}
			launches.push(launch)
			const browser: LaunchedBrowser = {
				page: launch.page,
				close: async () => {
					launch.closed = true
					fire()
				},
				onClose: (listener) => {
					listeners.push(listener)
				},
			}
			return browser
		},
	}
	return {
		launcher,
		launches,
		installs: () => installs,
		failNextLaunch: (error: Error) => {
			failNextLaunch = error
		},
	}
}
