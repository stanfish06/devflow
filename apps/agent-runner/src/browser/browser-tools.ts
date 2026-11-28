/**
 * The task browser's tools, written once for every agent. Each adapter turns a spec into its own
 * wire format: an SDK MCP tool for Claude (`mcp__browser__<name>`), a dynamic tool for Codex.
 * Results are plain text plus an optional image, and a failure is a result with `isError`, never a
 * failed Effect, so each adapter reports it to the model the same way.
 *
 * Tools that act on or read the page run under the agent's driver lease (BrowserService), so the
 * user's pane shows the agent at work, and they wait while the user has taken control. The
 * lifecycle tools (start, stop, status) never wait.
 */
import { Effect } from 'effect'
import * as z from 'zod'

import { BrowserPageError, describeCause } from '@/effects/services/browser/browser.errors'
import type { BrowserService, BrowserStatus } from '@/effects/services/browser/browser.service'

import { formatSnapshot } from './snapshot'
import { normalizeBrowserUrl } from './url'

export { normalizeBrowserUrl } from './url'

export interface BrowserToolContext {
	readonly taskId: string
	readonly sessionId: string
	readonly agent: 'claude' | 'codex'
}

export interface BrowserToolResult {
	readonly isError: boolean
	readonly text: string
	/** A screenshot for the model; `artifactPath` is the task artifact the stored event references. */
	readonly image?: { readonly jpegBase64: string; readonly artifactPath: string }
}

export type BrowserToolName = 'start' | 'stop' | 'status' | 'navigate' | 'snapshot'

type BrowserServiceShape = BrowserService['Service']

export interface BrowserToolSpec<I extends z.ZodObject> {
	readonly name: BrowserToolName
	readonly description: string
	readonly input: I
	run(browser: BrowserServiceShape, ctx: BrowserToolContext, args: z.infer<I>): Effect.Effect<BrowserToolResult>
}

/** A spec whose arguments are parsed at the call: adapters hand over whatever the agent sent. */
export interface BrowserTool {
	readonly name: BrowserToolName
	readonly description: string
	readonly input: z.ZodObject
	execute(browser: BrowserServiceShape, ctx: BrowserToolContext, args: unknown): Effect.Effect<BrowserToolResult>
}

export const NAVIGATION_TIMEOUT_MS = 30_000
export const SNAPSHOT_TIMEOUT_MS = 15_000

function defineBrowserTool<I extends z.ZodObject>(spec: BrowserToolSpec<I>): BrowserTool {
	return {
		name: spec.name,
		description: spec.description,
		input: spec.input,
		execute: (browser, ctx, args) => {
			const parsed = spec.input.safeParse(args ?? {})
			if (!parsed.success) {
				return Effect.succeed(
					failure(`Invalid arguments for browser_${spec.name}: ${z.prettifyError(parsed.error)}`),
				)
			}
			return spec.run(browser, ctx, parsed.data).pipe(
				Effect.catchCause((cause) =>
					Effect.logError('Browser tool failed unexpectedly').pipe(
						Effect.annotateLogs({ tool: spec.name, taskId: ctx.taskId, cause }),
						Effect.as(failure(`browser_${spec.name} failed unexpectedly. Try browser_status, then retry.`)),
					),
				),
				Effect.withSpan('browser.tool', {
					attributes: { tool: spec.name, agent: ctx.agent, task_id: ctx.taskId },
				}),
			)
		},
	}
}

const success = (text: string): BrowserToolResult => ({ isError: false, text })
const failure = (text: string): BrowserToolResult => ({ isError: true, text })
const failWith = (error: { readonly message: string }) => Effect.succeed(failure(error.message))

function describeStatus(status: BrowserStatus): string {
	switch (status.state) {
		case 'stopped':
			return 'The task browser is stopped. Call browser_start to start it.'
		case 'starting':
			return 'The task browser is starting.'
		case 'running': {
			const lines = [
				`The task browser is running.`,
				`URL: ${status.url ?? 'about:blank'}`,
				`Title: ${status.title || '(untitled)'}`,
			]
			if (status.driver?.kind === 'user') {
				lines.push('The user has taken control of it; page actions wait until they hand it back.')
			}
			return lines.join('\n')
		}
	}
}

/** Runs a page tool under the agent lease; a user who keeps control fails it with a message. */
const asAgent = (browser: BrowserServiceShape, ctx: BrowserToolContext, effect: Effect.Effect<BrowserToolResult>) =>
	browser
		.withAgentLease({ taskId: ctx.taskId, sessionId: ctx.sessionId, agent: ctx.agent }, effect)
		.pipe(Effect.catchTag('BrowserUserInControlError', failWith))

function navigationHint(error: BrowserPageError): string {
	const text = describeCause(error.cause)
	// Through a sandbox's SOCKS bridge a refused connection reads as a failed SOCKS connection.
	if (text.includes('ERR_CONNECTION_REFUSED') || text.includes('ERR_SOCKS_CONNECTION_FAILED'))
		return '\nNothing is listening at that address. Is the dev server running?'
	if (text.includes('ERR_SOCKS_CONNECTION_HOST_UNREACHABLE'))
		return "\nThe agent's sandbox cannot reach that host. In the Docker sandbox, the agent's container may have stopped."
	if (text.includes('ERR_PROXY_CONNECTION_FAILED'))
		return "\nThe browser lost its connection into the agent's sandbox (did its VM stop?). Call browser_stop, then browser_start."
	if (text.includes('ERR_NAME_NOT_RESOLVED')) return '\nThe host name does not resolve.'
	if (text.includes('Timeout'))
		return '\nThe page did not finish loading in time; it may still be usable. Call browser_snapshot.'
	return ''
}

const start = defineBrowserTool({
	name: 'start',
	description:
		"Start this task's browser: a Chromium run by devflow, shared with the user, that keeps its cookies and logins for this task across sessions. Call it before browser_navigate or browser_snapshot. Starting a browser that is already running just reports its current page. The first start may download Chromium, which takes a minute.",
	input: z.object({}),
	run: (browser, ctx) =>
		browser.start(ctx.taskId).pipe(
			Effect.map((status) => success(describeStatus(status))),
			Effect.catch(failWith),
		),
})

const stop = defineBrowserTool({
	name: 'stop',
	description:
		"Stop this task's browser. Its profile (cookies, logins, storage) is kept, so the next browser_start continues from it.",
	input: z.object({}),
	run: (browser, ctx) => browser.stop(ctx.taskId).pipe(Effect.as(success('The task browser is stopped.'))),
})

const status = defineBrowserTool({
	name: 'status',
	description: "Report whether this task's browser is running, and which page it shows.",
	input: z.object({}),
	run: (browser, ctx) => browser.status(ctx.taskId).pipe(Effect.map((current) => success(describeStatus(current)))),
})

const navigate = defineBrowserTool({
	name: 'navigate',
	description:
		"Open a URL in this task's browser and wait for the page to load. `localhost` is your own localhost, so http://localhost:<port> reaches a dev server you started. Returns the final URL, HTTP status and title; call browser_snapshot to read the page.",
	input: z.object({
		url: z.string().min(1).describe('The http or https URL to open, e.g. http://localhost:5173/signup'),
	}),
	run: (browser, ctx, args) => {
		const target = normalizeBrowserUrl(args.url)
		if ('error' in target) return Effect.succeed(failure(target.error))
		return asAgent(
			browser,
			ctx,
			Effect.gen(function* () {
				const page = yield* browser.page(ctx.taskId)
				const navigation = yield* Effect.tryPromise({
					try: () => page.goto(target.url, NAVIGATION_TIMEOUT_MS),
					catch: (cause) =>
						new BrowserPageError({ taskId: ctx.taskId, action: `Opening ${target.url}`, cause }),
				})
				const title = yield* Effect.tryPromise(() => page.title()).pipe(Effect.orElseSucceed(() => ''))
				return success(
					[
						`Opened ${navigation.url}`,
						`Status: ${navigation.status ?? 'none'}`,
						`Title: ${title || '(untitled)'}`,
					].join('\n'),
				)
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserPageError: (error) => Effect.succeed(failure(`${error.message}${navigationHint(error)}`)),
				}),
			),
		)
	},
})

const snapshot = defineBrowserTool({
	name: 'snapshot',
	description:
		"Read the page in this task's browser as an accessibility snapshot: roles, names, text and values, with a [ref=eN] marker on each element. Prefer this to screenshots for checking content and finding elements.",
	input: z.object({}),
	run: (browser, ctx) =>
		asAgent(
			browser,
			ctx,
			Effect.gen(function* () {
				const page = yield* browser.page(ctx.taskId)
				const tree = yield* Effect.tryPromise({
					try: () => page.snapshot(SNAPSHOT_TIMEOUT_MS),
					catch: (cause) => new BrowserPageError({ taskId: ctx.taskId, action: 'Reading the page', cause }),
				})
				const title = yield* Effect.tryPromise(() => page.title()).pipe(Effect.orElseSucceed(() => ''))
				return success(formatSnapshot({ url: page.url(), title, snapshot: tree }))
			}).pipe(Effect.catchTags({ BrowserNotRunningError: failWith, BrowserPageError: failWith })),
		),
})

export const BROWSER_TOOLS: ReadonlyArray<BrowserTool> = [start, stop, status, navigate, snapshot]
