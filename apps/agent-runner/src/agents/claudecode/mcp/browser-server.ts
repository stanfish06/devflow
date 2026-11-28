import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { Effect } from 'effect'

import {
	BROWSER_TOOLS,
	type BrowserTool,
	type BrowserToolContext,
	type BrowserToolResult,
} from '@/browser/browser-tools'
import type { BrowserService } from '@/effects/services/browser/browser.service'

/** Runs a browser tool's Effect; the session passes one bound to the daemon runtime, for its logger. */
export type RunBrowserEffect = <A>(effect: Effect.Effect<A>) => Promise<A>

export function toCallToolResult(result: BrowserToolResult) {
	return result.isError
		? { content: [{ type: 'text' as const, text: result.text }], isError: true }
		: { content: [{ type: 'text' as const, text: result.text }] }
}

function toSdkTool(
	spec: BrowserTool,
	browser: BrowserService['Service'],
	context: BrowserToolContext,
	run: RunBrowserEffect,
) {
	return tool(spec.name, spec.description, spec.input.shape, async (args) =>
		toCallToolResult(await run(spec.execute(browser, context, args))),
	)
}

/** The browser tools as SDK tool definitions, bound to one task and session. */
export function createClaudeBrowserTools(
	browser: BrowserService['Service'],
	context: BrowserToolContext,
	run: RunBrowserEffect = Effect.runPromise,
) {
	return BROWSER_TOOLS.map((spec) => toSdkTool(spec, browser, context, run))
}

/**
 * The `browser` SDK MCP server: the task browser's tools as `mcp__browser__<name>`. Like the
 * `devflow` server it runs in the daemon and reaches the CLI over the SDK's stdio pipe, whichever
 * sandbox the CLI is in. Sessions without a task get no browser.
 */
export function createBrowserMcpServer(
	browser: BrowserService['Service'],
	ctx: { readonly taskId: string | null; readonly sessionId: string },
	run: RunBrowserEffect = Effect.runPromise,
): ReturnType<typeof createSdkMcpServer> | null {
	if (!ctx.taskId) return null
	const context: BrowserToolContext = { taskId: ctx.taskId, sessionId: ctx.sessionId, agent: 'claude' }
	return createSdkMcpServer({ name: 'browser', tools: createClaudeBrowserTools(browser, context, run) })
}
