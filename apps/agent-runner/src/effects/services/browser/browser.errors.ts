import { Data } from 'effect'

import type { SessionSandbox } from '@/devflow/agent-sandbox'

/** Messages are written for the agent: each says what to do next. */

export class BrowserNotRunningError extends Data.TaggedError('BrowserNotRunningError')<{
	readonly taskId: string
}> {
	override get message() {
		return 'The task browser is not running. Call browser_start.'
	}
}

/** Chromium exited without being asked to; it stays down until the agent or the user restarts it. */
export class BrowserCrashedError extends Data.TaggedError('BrowserCrashedError')<{
	readonly taskId: string
}> {
	override get message() {
		return 'The task browser crashed. Call browser_restart to start it again on the same profile and page.'
	}
}

/** The user took control of the browser, and kept it longer than an agent call waits. */
export class BrowserUserInControlError extends Data.TaggedError('BrowserUserInControlError')<{
	readonly taskId: string
}> {
	override get message() {
		return 'The user is controlling the browser. Try again shortly.'
	}
}

/** The browser cannot reach into the task's sandbox right now; `reason` says why and what to do. */
export class BrowserSandboxUnavailableError extends Data.TaggedError('BrowserSandboxUnavailableError')<{
	readonly taskId: string
	readonly sandbox: SessionSandbox
	readonly reason: string
}> {
	override get message() {
		return this.reason
	}
}

export class BrowserTaskUnknownError extends Data.TaggedError('BrowserTaskUnknownError')<{
	readonly taskId: string
}> {
	override get message() {
		return `Task ${this.taskId} has not synced to this host yet, so its browser cannot start. Try again shortly.`
	}
}

export class BrowserLaunchError extends Data.TaggedError('BrowserLaunchError')<{
	readonly taskId: string
	readonly stage: 'install' | 'launch'
	readonly cause: unknown
}> {
	override get message() {
		const what = this.stage === 'install' ? 'Could not install Chromium' : 'Could not start Chromium'
		return `${what} for the task browser: ${describeCause(this.cause)}`
	}
}

export class BrowserPageError extends Data.TaggedError('BrowserPageError')<{
	readonly taskId: string
	readonly action: string
	readonly cause: unknown
}> {
	override get message() {
		// The browser went away under the call: what to do next matters more than what failed.
		if (this.cause instanceof BrowserCrashedError || this.cause instanceof BrowserNotRunningError) {
			return this.cause.message
		}
		return `${this.action} failed: ${describeCause(this.cause)}`
	}
}

const CAUSE_MAX_CHARS = 1_000

/**
 * An error without Playwright's call log and browser log, which repeat the whole Chromium command
 * line and would drown the line that matters. Of the browser log only Chromium's stderr lines are
 * kept, since that is where a missing system library shows up.
 */
export function describeCause(cause: unknown): string {
	const raw = cause instanceof Error ? cause.message : String(cause)
	const withoutCallLog = raw.split(/\n\s*Call log:/)[0] ?? raw
	const [head = '', browserLogs] = withoutCallLog.split(/\n\s*Browser logs:/)
	const stderr = (browserLogs ?? '')
		.split('\n')
		.filter((line) => line.includes('[err]'))
		.map((line) => line.replace(/^.*?\[err\]\s*/, ''))
		.slice(0, 5)
	const text = [head.trim(), ...stderr].join('\n')
	return text.length > CAUSE_MAX_CHARS ? `${text.slice(0, CAUSE_MAX_CHARS)}…` : text
}
