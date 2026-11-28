/**
 * How the task browser reaches the agent's `localhost`. Chromium runs on the daemon host; the agent
 * may run in a VM or a container, where `localhost` is somewhere else. Each sandbox mode gets a
 * proxy whose connections are dialed from inside that sandbox, so `http://localhost:5173` in the
 * browser is the agent's own dev server.
 *
 * Only `none` is supported so far: the agent runs on the host, and the browser connects directly.
 */
import { Effect } from 'effect'

import type { SessionSandbox } from '@/devflow/agent-sandbox'
import { BrowserSandboxUnsupportedError } from '@/effects/services/browser/browser.errors'

import type { BrowserProxy } from './browser-launcher'

export function isBrowserSandboxSupported(sandbox: SessionSandbox): boolean {
	return sandbox === 'none'
}

/** The proxy for a task's browser: null to connect directly. */
export function forTask(task: {
	readonly id: string
	readonly sandbox: SessionSandbox
}): Effect.Effect<BrowserProxy | null, BrowserSandboxUnsupportedError> {
	return isBrowserSandboxSupported(task.sandbox)
		? Effect.succeed(null)
		: Effect.fail(new BrowserSandboxUnsupportedError({ taskId: task.id, sandbox: task.sandbox }))
}
