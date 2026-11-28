import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { Effect } from 'effect'

import {
	BROWSER_TOOLS,
	type BrowserTool,
	type BrowserToolContext,
	type BrowserToolResult,
	resultText,
} from '@/browser/browser-tools'
import type { ScreenshotStore } from '@/browser/screenshot-store'
import type { BrowserService } from '@/effects/services/browser/browser.service'

/** Runs a browser tool's Effect; the session passes one bound to the daemon runtime, for its logger. */
export type RunBrowserEffect = <A>(effect: Effect.Effect<A>) => Promise<A>

/**
 * A tool result as MCP content. A screenshot goes to the model as an image block, after the text
 * that references its artifact; the stored event keeps only the text (event-transformations.ts).
 */
export function toCallToolResult(result: BrowserToolResult) {
	const text = { type: 'text' as const, text: resultText(result) }
	if (result.isError) return { content: [text], isError: true }
	if (!result.image) return { content: [text] }
	return {
		content: [text, { type: 'image' as const, data: result.image.jpegBase64, mimeType: 'image/jpeg' }],
	}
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
	ctx: {
		readonly taskId: string | null
		readonly sessionId: string
		/** Keeps the session's screenshots as task artifacts. */
		readonly screenshots?: ScreenshotStore
	},
	run: RunBrowserEffect = Effect.runPromise,
): ReturnType<typeof createSdkMcpServer> | null {
	if (!ctx.taskId) return null
	const context: BrowserToolContext = {
		taskId: ctx.taskId,
		sessionId: ctx.sessionId,
		agent: 'claude',
		screenshots: ctx.screenshots,
	}
	return createSdkMcpServer({ name: 'browser', tools: createClaudeBrowserTools(browser, context, run) })
}
