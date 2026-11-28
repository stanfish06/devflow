import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { Effect, Layer, Stream } from 'effect'

import type {
	BrowserLaunchOptions,
	BrowserLauncher,
	BrowserNavigation,
	BrowserPage,
	LaunchedBrowser,
} from '@/browser/browser-launcher'
import type { Screencast, ScreencastFrame } from '@/browser/screencast'
import { BrowserNotRunningError } from '@/effects/services/browser/browser.errors'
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
			list: Effect.succeed([]),
			events: Stream.empty,
		}),
	)
}

/**
 * A BrowserService over one fake page, for adapter tests: stopped until `start`, and `page` fails
 * the way the real service does while it is stopped.
 */
export function makeFakeBrowserService() {
	const page = new FakeBrowserPage()
	let running = false
	const browser = BrowserService.of({
		start: () =>
			Effect.sync(() => {
				running = true
				return { state: 'running' as const, url: page.url(), title: '' }
			}),
		stop: () =>
			Effect.sync(() => {
				running = false
			}),
		status: () =>
			Effect.sync(() =>
				running ? { state: 'running' as const, url: page.url() } : { state: 'stopped' as const },
			),
		page: (taskId) =>
			running ? Effect.succeed<BrowserPage>(page) : Effect.fail(new BrowserNotRunningError({ taskId })),
		stopAll: Effect.void,
		list: Effect.succeed([]),
		events: Stream.empty as Stream.Stream<BrowserEvent>,
	})
	return { browser, page }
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

	/** The running screencast's frame sink; null while none runs. */
	screencastSink: ((frame: ScreencastFrame) => void) | null = null
	screencastStarts = 0
	/** Makes the next screencast fail to start. */
	failScreencast: Error | undefined
	private readonly navigationListeners = new Set<() => void>()

	startScreencast(onFrame: (frame: ScreencastFrame) => void): Promise<Screencast> {
		if (this.failScreencast) return Promise.reject(this.failScreencast)
		this.screencastStarts += 1
		this.screencastSink = onFrame
		return Promise.resolve({
			stop: async () => {
				if (this.screencastSink === onFrame) this.screencastSink = null
			},
		})
	}

	onNavigated(listener: () => void) {
		this.navigationListeners.add(listener)
		return () => {
			this.navigationListeners.delete(listener)
		}
	}

	/** Simulates the page navigating on its own, as a click or a redirect would. */
	navigateTo(url: string, title = '') {
		this.currentUrl = url
		this.currentTitle = title
		for (const listener of this.navigationListeners) listener()
	}

	/** Simulates Chromium painting a frame. */
	paint(frame: ScreencastFrame = { jpegBase64: '/9j/AA==', width: 1280, height: 800 }) {
		this.screencastSink?.(frame)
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
	let failNextScreencast: Error | undefined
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
			const page = new FakeBrowserPage()
			page.failScreencast = failNextScreencast
			failNextScreencast = undefined
			const launch: FakeLaunch = {
				profileDir,
				options,
				page,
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
		failNextScreencast: (error: Error) => {
			failNextScreencast = error
		},
	}
}
