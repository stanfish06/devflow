/**
 * The task browser's tools for Codex, as app-server dynamic tools (experimental; the client must
 * initialize with `capabilities.experimentalApi`). A thread gets them on `thread/start`, and Codex
 * stores them with the thread: a resumed thread keeps them, in a new process too, and
 * `thread/resume` cannot add them to a thread that started without them.
 *
 * Codex reserves the `mcp__` prefix and the `browser` namespace, so the tools are plain functions
 * named `devflow_browser_<name>`. Calls arrive as `item/tool/call` server requests and are answered
 * with `{success, contentItems}`. The completed `dynamicToolCall` item is recorded under Claude's
 * `mcp__browser__<name>`, so the thread renders both agents' browser steps the same way.
 */
import { Effect } from 'effect'
import * as z from 'zod'

import type { BrowserService } from '@/effects/services/browser/browser.service'

import {
	BROWSER_TOOL_EVENT_PREFIX,
	BROWSER_TOOLS,
	type BrowserTool,
	type BrowserToolContext,
	type BrowserToolResult,
	resultText,
} from './browser-tools'

export const CODEX_BROWSER_TOOL_PREFIX = 'devflow_browser_'

/** The name Claude's calls carry, which the recorded Codex calls share. */
export const RECORDED_BROWSER_TOOL_PREFIX = BROWSER_TOOL_EVENT_PREFIX

/** A `thread/start` dynamic tool (Codex `DynamicToolSpec`, function variant). */
export interface CodexDynamicTool {
	readonly type: 'function'
	readonly name: string
	readonly description: string
	readonly inputSchema: Record<string, unknown>
}

/** One entry of a dynamic tool call's output (Codex `DynamicToolCallOutputContentItem`). */
export type CodexContentItem =
	| { readonly type: 'inputText'; readonly text: string }
	| { readonly type: 'inputImage'; readonly imageUrl: string }

/** The reply to an `item/tool/call` server request (Codex `DynamicToolCallResponse`). */
export interface CodexToolCallResponse {
	readonly success: boolean
	readonly contentItems: ReadonlyArray<CodexContentItem>
}

const toolsByCodexName = new Map(BROWSER_TOOLS.map((spec) => [`${CODEX_BROWSER_TOOL_PREFIX}${spec.name}`, spec]))

// Descriptions and results name the tools as `browser_<name>`, which reads right for Claude
// (`mcp__browser__<name>`). Codex has them as `devflow_browser_<name>`.
const toolReference = new RegExp(`(?<![\\w-])browser_(${BROWSER_TOOLS.map((spec) => spec.name).join('|')})\\b`, 'g')

/** Points the text's `browser_<name>` references at the Codex tool names. */
export function forCodex(text: string): string {
	return text.replace(toolReference, `${CODEX_BROWSER_TOOL_PREFIX}$1`)
}

/** The browser tool a Codex dynamic tool call names, or null for any other tool. */
export function codexBrowserTool(tool: unknown): BrowserTool | null {
	return typeof tool === 'string' ? (toolsByCodexName.get(tool) ?? null) : null
}

export function isCodexBrowserTool(tool: unknown): tool is string {
	return codexBrowserTool(tool) !== null
}

function inputSchema(spec: BrowserTool): Record<string, unknown> {
	// Codex keeps the JSON Schema subset the model accepts; the dialect marker is not part of it.
	const { $schema: _dialect, ...schema } = z.toJSONSchema(spec.input) as Record<string, unknown>
	return schema
}

/** The `dynamicTools` for `thread/start`. */
export function toDynamicTools(): CodexDynamicTool[] {
	return BROWSER_TOOLS.map((spec) => ({
		type: 'function',
		name: `${CODEX_BROWSER_TOOL_PREFIX}${spec.name}`,
		description: forCodex(spec.description),
		inputSchema: inputSchema(spec),
	}))
}

/**
 * A tool result as Codex content: the text, then the screenshot as a data URL. The text carries the
 * screenshot's artifact reference, which is all the recorded event keeps (recordedBrowserToolCall).
 */
export function toCodexContentItems(result: BrowserToolResult): CodexContentItem[] {
	const items: CodexContentItem[] = [{ type: 'inputText', text: forCodex(resultText(result)) }]
	if (result.image) {
		items.push({ type: 'inputImage', imageUrl: `data:image/jpeg;base64,${result.image.jpegBase64}` })
	}
	return items
}

/** A reply that reports a failure to the model, as a tool result rather than a protocol error. */
export function codexToolFailure(text: string): CodexToolCallResponse {
	return { success: false, contentItems: [{ type: 'inputText', text }] }
}

/** Runs one `item/tool/call` for a browser tool. No approval: every browser tool is allowed. */
export function runCodexBrowserTool(
	browser: BrowserService['Service'],
	context: BrowserToolContext,
	tool: string,
	args: unknown,
): Effect.Effect<CodexToolCallResponse> {
	const spec = codexBrowserTool(tool)
	if (!spec) return Effect.succeed(codexToolFailure(`${tool} is not a task browser tool.`))
	return spec
		.execute(browser, context, args)
		.pipe(Effect.map((result) => ({ success: !result.isError, contentItems: toCodexContentItems(result) })))
}

/** The conversation events for a completed `dynamicToolCall` item, or null for other tools. */
interface RecordedDynamicItem {
	readonly tool?: unknown
	readonly arguments?: unknown
	readonly contentItems?: unknown
	readonly success?: unknown
}

export function recordedBrowserToolCall(item: RecordedDynamicItem) {
	const spec = codexBrowserTool(item.tool)
	return spec
		? recordedDynamicToolCall(item, RECORDED_BROWSER_TOOL_PREFIX + spec.name, 'The browser tool call failed.')
		: null
}

export function recordedDynamicToolCall(item: RecordedDynamicItem, toolName: string, failure: string) {
	// Only the text is kept: a screenshot's data URL never reaches the stored events, and the text
	// already references the screenshot's artifact.
	const text = Array.isArray(item.contentItems)
		? item.contentItems
				.flatMap((entry: { type?: unknown; text?: unknown }) =>
					entry?.type === 'inputText' && typeof entry.text === 'string' ? [entry.text] : [],
				)
				.join('\n')
		: ''
	return {
		toolName,
		input: item.arguments ?? {},
		// A call Codex could not complete (no reply, a protocol error) has no content.
		result: text || (item.success === false ? failure : ''),
	}
}
