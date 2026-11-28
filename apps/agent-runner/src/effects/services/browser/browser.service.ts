import { Context, type Effect } from 'effect'

import type { BrowserPage } from '@/browser/browser-launcher'

import type {
	BrowserLaunchError,
	BrowserNotRunningError,
	BrowserSandboxUnavailableError,
	BrowserTaskUnknownError,
} from './browser.errors'

export type BrowserState = 'stopped' | 'starting' | 'running'

export interface BrowserStatus {
	readonly state: BrowserState
	readonly url?: string
	readonly title?: string
}

export type BrowserStartError = BrowserSandboxUnavailableError | BrowserTaskUnknownError | BrowserLaunchError

/**
 * One Chromium per task, owned by the daemon. A browser is off until the agent or the user starts
 * it; both reach the same instance, whichever agent or session is running.
 */
export class BrowserService extends Context.Service<
	BrowserService,
	{
		/** Starts the task's browser, or returns its status when it is already running. */
		readonly start: (taskId: string) => Effect.Effect<BrowserStatus, BrowserStartError>
		/** Closes the task's browser; a stopped browser stays stopped. */
		readonly stop: (taskId: string) => Effect.Effect<void>
		readonly status: (taskId: string) => Effect.Effect<BrowserStatus>
		/** The running browser's page. */
		readonly page: (taskId: string) => Effect.Effect<BrowserPage, BrowserNotRunningError>
		/** Closes every browser, for daemon shutdown. */
		readonly stopAll: Effect.Effect<void>
	}
>()('BrowserService') {}
