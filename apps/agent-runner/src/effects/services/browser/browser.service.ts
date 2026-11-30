import type {
	BrowserAgent,
	BrowserDiagnostics,
	BrowserDriver,
	BrowserEvent,
	BrowserInputEvent,
} from '@devflow/api-contract/lib/browser'
import { Context, type Effect, type Stream } from 'effect'

import type { BrowserPage } from '@/browser/browser-launcher'

import type {
	BrowserCrashedError,
	BrowserLaunchError,
	BrowserNotRunningError,
	BrowserSandboxUnavailableError,
	BrowserTaskUnknownError,
	BrowserUserInControlError,
} from './browser.errors'

export type { BrowserAgent, BrowserDiagnostics, BrowserDriver } from '@devflow/api-contract/lib/browser'

/** `crashed`: Chromium exited without being asked to, and stays down until restarted. */
export type BrowserState = 'stopped' | 'starting' | 'running' | 'crashed'

export interface BrowserStatus {
	readonly state: BrowserState
	readonly url?: string
	readonly title?: string
	/** Why the last start failed, on the `stopped` status that start leaves behind, or why it crashed. */
	readonly error?: string
	/** Who drives a running browser. */
	readonly driver?: BrowserDriver
	/** A running browser's console errors and failed requests on the current page. */
	readonly diagnostics?: BrowserDiagnostics
}

/** The agent call that wants the page. */
export interface AgentLeaseRequest {
	readonly taskId: string
	readonly sessionId: string
	readonly agent: BrowserAgent
}

/** What the user does to the page from the pane. */
export type BrowserUserAction =
	| { readonly type: 'navigate'; readonly url: string }
	| { readonly type: 'back' }
	| { readonly type: 'forward' }
	| { readonly type: 'reload' }
	| { readonly type: 'input'; readonly events: ReadonlyArray<BrowserInputEvent> }

/**
 * `dropped`: an agent holds the page, so the user's action was ignored. `invalid`: a URL the
 * browser does not open. `not-running`: there is no page to act on.
 */
export type BrowserUserActionOutcome = 'done' | 'dropped' | 'invalid' | 'not-running'

export interface TaskBrowserStatus {
	readonly taskId: string
	readonly status: BrowserStatus
}

export type BrowserStartError = BrowserSandboxUnavailableError | BrowserTaskUnknownError | BrowserLaunchError

/**
 * One Chromium per task, owned by the daemon. A browser is off until the agent or the user starts
 * it; both reach the same instance, whichever agent or session is running. Nothing starts it on
 * its own: not a crash, not a daemon start. Each start reopens the task's profile and its last
 * page (browser-state.ts), and a browser nobody uses for 15 minutes stops.
 */
export class BrowserService extends Context.Service<
	BrowserService,
	{
		/**
		 * Starts the task's browser on its profile and last page, or returns its status when it is
		 * already running. A crashed browser starts again.
		 */
		readonly start: (taskId: string) => Effect.Effect<BrowserStatus, BrowserStartError>
		/** Closes the task's browser and starts it again; a stopped or crashed one just starts. */
		readonly restart: (taskId: string) => Effect.Effect<BrowserStatus, BrowserStartError>
		/** Closes the task's browser; a stopped browser stays stopped, and a crashed one reads as stopped. */
		readonly stop: (taskId: string) => Effect.Effect<void>
		/** Stops the task's browser and deletes its profile and state, for an archived task. */
		readonly purge: (taskId: string) => Effect.Effect<void>
		/** The tasks that have a browser profile on this host. */
		readonly storedTaskIds: Effect.Effect<ReadonlyArray<string>>
		readonly status: (taskId: string) => Effect.Effect<BrowserStatus>
		/**
		 * The running browser's page. A call on it that fails because the browser went away fails
		 * with the error that says so (BrowserCrashedError, BrowserNotRunningError) as its cause.
		 */
		readonly page: (taskId: string) => Effect.Effect<BrowserPage, BrowserNotRunningError | BrowserCrashedError>
		/**
		 * Runs an agent's browser call holding the driver lease, so the user's pane shows that the
		 * agent is driving and ignores the user's input. The lease outlives the call by a few
		 * seconds, so a run of calls holds it throughout; it ends sooner when the session's turn
		 * ends. While the user has control the call waits, and fails if the user keeps it.
		 * A browser that is not running takes no lease: the call reports that itself.
		 */
		readonly withAgentLease: <A, E, R>(
			request: AgentLeaseRequest,
			effect: Effect.Effect<A, E, R>,
		) => Effect.Effect<A, E | BrowserUserInControlError, R>
		/** The session's turn ended: its agent lease, if it holds one, ends now. */
		readonly turnEnded: (sessionId: string) => Effect.Effect<void>
		/** The user takes the page from the agent; it ends on release or when the user goes quiet. */
		readonly takeControl: (taskId: string) => Effect.Effect<void>
		readonly releaseControl: (taskId: string) => Effect.Effect<void>
		/** The user's navigation or input from the pane, ignored while an agent drives. */
		readonly userAction: (taskId: string, action: BrowserUserAction) => Effect.Effect<BrowserUserActionOutcome>
		/** Closes every browser, for daemon shutdown. */
		readonly stopAll: Effect.Effect<void>
		/** The status of every browser that is starting, running or crashed. */
		readonly list: Effect.Effect<ReadonlyArray<TaskBrowserStatus>>
		/**
		 * Status changes and screencast frames of every task browser, from subscription on, whether
		 * the agent or the user drives it. The relay client publishes them to the task's watchers.
		 */
		readonly events: Stream.Stream<BrowserEvent>
	}
>()('BrowserService') {}
