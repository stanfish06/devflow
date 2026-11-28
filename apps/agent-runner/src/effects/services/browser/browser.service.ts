import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { Context, type Effect, type Stream } from 'effect'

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
	/** Why the last start failed, on the `stopped` status that start leaves behind. */
	readonly error?: string
}

export interface TaskBrowserStatus {
	readonly taskId: string
	readonly status: BrowserStatus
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
		/** The status of every browser that is starting or running. */
		readonly list: Effect.Effect<ReadonlyArray<TaskBrowserStatus>>
		/**
		 * Status changes and screencast frames of every task browser, from subscription on, whether
		 * the agent or the user drives it. The relay client publishes them to the task's watchers.
		 */
		readonly events: Stream.Stream<BrowserEvent>
	}
>()('BrowserService') {}
