import type { BrowserEvent, BrowserInputEvent } from '@devflow/api-contract/lib/browser'
import { Effect, Layer, Stream } from 'effect'

import {
	type BrowserActionResult,
	type BrowserLaunchOptions,
	type BrowserLauncher,
	type BrowserNavigation,
	type BrowserPage,
	type BrowserPageAction,
	type BrowserScreenshot,
	type BrowserScreenshotOptions,
	type BrowserViewport,
	type BrowserWaitCondition,
	DEFAULT_BROWSER_VIEWPORT,
	type LaunchedBrowser,
} from '@/browser/browser-launcher'
import { PageDiagnostics } from '@/browser/page-diagnostics'
import type { Screencast, ScreencastFrame } from '@/browser/screencast'
import { describeRef, staleRefError } from '@/browser/snapshot'
import { BrowserCrashedError, BrowserNotRunningError } from '@/effects/services/browser/browser.errors'
import { BrowserService, type BrowserStatus } from '@/effects/services/browser/browser.service'

/** BrowserService for session tests that never turn the agent browser on. */
export function makeUnusedBrowserService() {
	return Layer.succeed(
		BrowserService,
		BrowserService.of({
			start: () => Effect.die('unused BrowserService.start'),
			restart: () => Effect.die('unused BrowserService.restart'),
			stop: () => Effect.die('unused BrowserService.stop'),
			purge: () => Effect.die('unused BrowserService.purge'),
			storedTaskIds: Effect.succeed([]),
			status: () => Effect.die('unused BrowserService.status'),
			page: () => Effect.die('unused BrowserService.page'),
			withAgentLease: () => Effect.die('unused BrowserService.withAgentLease'),
			// Every Claude turn hands the browser back, whether or not the session used it.
			turnEnded: () => Effect.void,
			takeControl: () => Effect.die('unused BrowserService.takeControl'),
			releaseControl: () => Effect.die('unused BrowserService.releaseControl'),
			userAction: () => Effect.die('unused BrowserService.userAction'),
			stopAll: Effect.void,
			list: Effect.succeed([]),
			events: Stream.empty,
		}),
	)
}

/**
 * A BrowserService over one fake page, for adapter tests: stopped until `start`, and `page` fails
 * the way the real service does while it is stopped or crashed. Agent calls run without a lease;
 * the leases asked for, the turns ended and the restarts are recorded.
 */
export function makeFakeBrowserService() {
	const page = new FakeBrowserPage()
	const leases: Array<{ readonly taskId: string; readonly sessionId: string; readonly agent: string }> = []
	const endedTurns: string[] = []
	let state: 'stopped' | 'running' | 'crashed' = 'stopped'
	let restarts = 0
	const running = () => ({ state: 'running' as const, url: page.url(), title: '' })
	const browser = BrowserService.of({
		start: () =>
			Effect.sync(() => {
				state = 'running'
				return running()
			}),
		restart: () =>
			Effect.sync(() => {
				restarts += 1
				state = 'running'
				return running()
			}),
		stop: () =>
			Effect.sync(() => {
				state = 'stopped'
			}),
		purge: () => Effect.void,
		storedTaskIds: Effect.succeed([]),
		status: () =>
			Effect.sync((): BrowserStatus => {
				if (state === 'running') return { state: 'running', url: page.url() }
				if (state === 'crashed') return { state: 'crashed', error: 'Chromium exited unexpectedly.' }
				return { state: 'stopped' }
			}),
		page: (taskId) => {
			if (state === 'running') return Effect.succeed<BrowserPage>(page)
			if (state === 'crashed') return Effect.fail(new BrowserCrashedError({ taskId }))
			return Effect.fail(new BrowserNotRunningError({ taskId }))
		},
		withAgentLease: (request, effect) =>
			Effect.suspend(() => {
				leases.push({ ...request })
				return effect
			}),
		turnEnded: (sessionId) => Effect.sync(() => void endedTurns.push(sessionId)),
		takeControl: () => Effect.void,
		releaseControl: () => Effect.void,
		userAction: () => Effect.succeed('done' as const),
		stopAll: Effect.void,
		list: Effect.succeed([]),
		events: Stream.empty as Stream.Stream<BrowserEvent>,
	})
	return {
		browser,
		page,
		leases,
		endedTurns,
		restarts: () => restarts,
		/** Simulates Chromium exiting on its own. */
		crash: () => {
			state = 'crashed'
		},
	}
}

/** A page that records navigations and answers snapshots from a script. */
export class FakeBrowserPage implements BrowserPage {
	currentUrl = 'about:blank'
	currentTitle = ''
	snapshotText = '- generic [ref=e1]'
	readonly visited: string[] = []
	/** Replaces the default navigation, for errors and redirects. */
	onGoto: ((url: string) => Promise<BrowserNavigation>) | undefined
	private failClosed: (error: Error) => void = () => undefined
	/** A call that does not finish on its own: it fails once the test closes the page. */
	readonly closed: Promise<never> = new Promise<never>((_, reject) => {
		this.failClosed = reject
	})

	constructor() {
		// Only the calls a test makes wait on it; a page nobody closes must not reject unheard.
		this.closed.catch(() => undefined)
	}

	/** Fails the calls waiting on `closed`, as Playwright does when the page closes under them. */
	close(error: Error) {
		this.failClosed(error)
	}
	readonly diagnostics = new PageDiagnostics()
	/** The pages `goto` opened, for back and forward. */
	private history: string[] = []
	private position = -1

	url() {
		return this.currentUrl
	}

	title() {
		return Promise.resolve(this.currentTitle)
	}

	async goto(url: string) {
		this.visited.push(url)
		let navigation: BrowserNavigation
		if (this.onGoto) navigation = await this.onGoto(url)
		else {
			this.currentUrl = url
			navigation = { url, status: 200 }
		}
		this.history = [...this.history.slice(0, this.position + 1), this.currentUrl]
		this.position = this.history.length - 1
		return navigation
	}

	/** History moves, reloads and replayed inputs, in order: `back`, `reload`, `input:mouse`, … */
	readonly actions: string[] = []
	readonly inputs: BrowserInputEvent[] = []

	goBack() {
		this.actions.push('back')
		return Promise.resolve(this.moveInHistory(-1))
	}

	goForward() {
		this.actions.push('forward')
		return Promise.resolve(this.moveInHistory(1))
	}

	reload() {
		this.actions.push('reload')
		return Promise.resolve({ url: this.currentUrl, status: 200 })
	}

	private moveInHistory(step: number): BrowserNavigation | null {
		const target = this.history[this.position + step]
		if (target === undefined) return null
		this.position += step
		this.currentUrl = target
		return { url: target, status: 200 }
	}

	/** The agent's actions, in order. */
	readonly acts: BrowserPageAction[] = []
	/** Refs whose elements are gone, which the page rejects as stale. */
	readonly staleRefs = new Set<string>()
	/** Replaces the default action, for errors, navigations and console output. */
	onAct: ((action: BrowserPageAction) => Promise<BrowserActionResult>) | undefined

	async act(action: BrowserPageAction): Promise<BrowserActionResult> {
		this.acts.push(action)
		if ('ref' in action && this.staleRefs.has(action.ref)) throw staleRefError(action.ref)
		if (this.onAct) return this.onAct(action)
		const element = 'ref' in action ? describeRef(this.snapshotText, action.ref) : null
		return action.type === 'select' ? { element, selected: [action.value] } : { element }
	}

	readonly waits: BrowserWaitCondition[] = []
	/** Replaces the default wait, which resolves at once. */
	onWaitFor: ((condition: BrowserWaitCondition, timeoutMs: number) => Promise<void>) | undefined

	waitFor(condition: BrowserWaitCondition, timeoutMs: number) {
		this.waits.push(condition)
		return this.onWaitFor ? this.onWaitFor(condition, timeoutMs) : Promise.resolve()
	}

	size: BrowserViewport = DEFAULT_BROWSER_VIEWPORT

	viewport() {
		return this.size
	}

	resize(viewport: BrowserViewport) {
		this.size = viewport
		return Promise.resolve()
	}

	readonly evaluated: string[] = []
	/** Answers evaluations; undefined by default. */
	onEvaluate: ((expression: string) => Promise<unknown>) | undefined

	evaluate(expression: string) {
		this.evaluated.push(expression)
		return this.onEvaluate ? this.onEvaluate(expression) : Promise.resolve(undefined)
	}

	dispatchInput(event: BrowserInputEvent) {
		this.actions.push(`input:${event.type}`)
		this.inputs.push(event)
		return Promise.resolve()
	}

	snapshot() {
		return Promise.resolve(this.snapshotText)
	}

	/** The JPEG the next screenshot returns: a JPEG header, enough for content checks. */
	screenshotBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
	readonly screenshots: BrowserScreenshotOptions[] = []
	/** Replaces the default screenshot, for errors. */
	onScreenshot: ((options: BrowserScreenshotOptions) => Promise<BrowserScreenshot>) | undefined

	screenshot(options: BrowserScreenshotOptions): Promise<BrowserScreenshot> {
		this.screenshots.push(options)
		if (this.onScreenshot) return this.onScreenshot(options)
		return Promise.resolve({
			jpeg: this.screenshotBytes,
			width: 1280,
			height: options.fullPage ? 2400 : 800,
		})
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
	let failNextGoto: Error | undefined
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
			page.size = options.viewport
			if (failNextGoto) {
				const error = failNextGoto
				failNextGoto = undefined
				page.onGoto = async (url) => {
					page.onGoto = undefined
					page.currentUrl = 'chrome-error://chromewebdata/'
					throw Object.assign(error, { url })
				}
			}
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
		/** Makes the next browser's first navigation fail, as a dev server that is down would. */
		failNextGoto: (error: Error) => {
			failNextGoto = error
		},
	}
}
