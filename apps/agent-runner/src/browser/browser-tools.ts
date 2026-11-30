/**
 * The task browser's tools, written once for every agent. Each adapter turns a spec into its own
 * wire format: an SDK MCP tool for Claude (`mcp__browser__<name>`), a dynamic tool for Codex.
 * Results are plain text plus an optional image, and a failure is a result with `isError`, never a
 * failed Effect, so each adapter reports it to the model the same way.
 *
 * Tools that act on or read the page run under the agent's driver lease (BrowserService), so the
 * user's pane shows the agent at work, and they wait while the user has taken control. The
 * lifecycle tools (start, restart, stop, status) never wait, and neither do console and network: they read
 * what the page already reported, not the page, so the agent can read them while the user
 * reproduces a bug.
 *
 * Acting tools report what changed rather than a whole new snapshot: the page they led to, and
 * the console errors and failed requests the action caused. The agent snapshots again when it
 * needs the page.
 */
import { Effect, Option } from 'effect'
import * as z from 'zod'

import { BrowserPageError, describeCause } from '@/effects/services/browser/browser.errors'
import type { BrowserService, BrowserStatus } from '@/effects/services/browser/browser.service'

import {
	BROWSER_VIEWPORT_LIMITS,
	type BrowserActionResult,
	type BrowserNavigation,
	type BrowserPage,
	type BrowserPageAction,
} from './browser-launcher'
import { type DiagnosticsCursor, formatConsole, formatNetwork, troubleHint } from './page-diagnostics'
import type { ScreenshotStore } from './screenshot-store'
import { ElementRefError, formatSnapshot, SNAPSHOT_REF_PATTERN } from './snapshot'
import { normalizeBrowserUrl } from './url'

export { normalizeBrowserUrl } from './url'

export interface BrowserToolContext {
	readonly taskId: string
	readonly sessionId: string
	readonly agent: 'claude' | 'codex'
	/** Keeps screenshots as task artifacts; without it the model still sees them, but nothing is kept. */
	readonly screenshots?: ScreenshotStore | undefined
}

export interface BrowserToolResult {
	readonly isError: boolean
	readonly text: string
	/**
	 * A screenshot for the model. `artifactPath` is the task artifact the stored event references
	 * instead of the image; it is missing when the screenshot could not be kept.
	 */
	readonly image?: { readonly jpegBase64: string; readonly artifactPath?: string | undefined }
}

/** The names Claude's calls carry (`mcp__browser__<name>`), under which Codex's are recorded too. */
export const BROWSER_TOOL_EVENT_PREFIX = 'mcp__browser__'

export type BrowserToolName =
	| 'start'
	| 'restart'
	| 'stop'
	| 'status'
	| 'navigate'
	| 'back'
	| 'forward'
	| 'reload'
	| 'wait_for'
	| 'snapshot'
	| 'screenshot'
	| 'console'
	| 'network'
	| 'click'
	| 'type'
	| 'press'
	| 'select'
	| 'hover'
	| 'resize'
	| 'evaluate'

/**
 * The result's text as both the model and the stored event get it: a screenshot adds a markdown
 * reference to its artifact, which the thread renders as the image. Adapters send the image to the
 * model separately and never store it.
 */
export function resultText(result: BrowserToolResult): string {
	const path = result.image?.artifactPath
	return path ? `${result.text}\n![screenshot](${path})` : result.text
}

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
export const SCREENSHOT_TIMEOUT_MS = 15_000
/** How long an action waits for its element to be visible, enabled and still. */
export const ACTION_TIMEOUT_MS = 10_000
export const WAIT_FOR_DEFAULT_TIMEOUT_MS = 10_000
export const WAIT_FOR_MAX_MS = 30_000
export const EVALUATE_TIMEOUT_MS = 10_000
/** An evaluate result past this is cut; the agent can evaluate a narrower expression. */
export const EVALUATE_RESULT_MAX_CHARS = 20_000
export const VIEWPORT_LIMITS = BROWSER_VIEWPORT_LIMITS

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

/** A page call that failed; a ref the page cannot resolve says so plainly, with what to do. */
const failPage = (error: BrowserPageError) =>
	Effect.succeed(failure(error.cause instanceof ElementRefError ? error.cause.message : error.message))

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === 'TimeoutError'

/** One Playwright call on the page; its failure names what the agent was doing. */
const onPage = <A>(ctx: BrowserToolContext, action: string, run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) => new BrowserPageError({ taskId: ctx.taskId, action, cause }),
	})

const pageTitle = (page: BrowserPage) => Effect.tryPromise(() => page.title()).pipe(Effect.orElseSucceed(() => ''))

function describeStatus(status: BrowserStatus): string {
	switch (status.state) {
		case 'stopped':
			return 'The task browser is stopped. Call browser_start to start it.'
		case 'starting':
			return 'The task browser is starting.'
		case 'crashed':
			return `The task browser crashed${status.error ? ` (${status.error.replace(/\.$/, '')})` : ''}. Call browser_restart to start it again on the same profile and page.`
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

/** A page the agent opened, went back or forward to, or reloaded: where it is, and any trouble. */
const describeNavigation = (
	page: BrowserPage,
	verb: string,
	navigation: BrowserNavigation,
	before: DiagnosticsCursor,
) =>
	Effect.gen(function* () {
		const title = yield* pageTitle(page)
		const lines = [
			`${verb} ${navigation.url}`,
			`Status: ${navigation.status ?? 'none'}`,
			`Title: ${title || '(untitled)'}`,
		]
		const trouble = troubleHint(page.diagnostics.countSince(before))
		if (trouble) lines.push(trouble)
		return lines.join('\n')
	})

function navigationHint(error: BrowserPageError): string {
	const text = describeCause(error.cause)
	// Through a sandbox's SOCKS bridge a refused connection reads as a failed SOCKS connection.
	if (text.includes('ERR_CONNECTION_REFUSED') || text.includes('ERR_SOCKS_CONNECTION_FAILED'))
		return '\nNothing is listening at that address. Is the dev server running?'
	if (text.includes('ERR_SOCKS_CONNECTION_HOST_UNREACHABLE'))
		return "\nThe agent's sandbox cannot reach that host. In the Docker sandbox, the agent's container may have stopped."
	if (text.includes('ERR_PROXY_CONNECTION_FAILED'))
		return "\nThe browser lost its connection into the agent's sandbox (did its VM stop?). Call browser_restart to connect again."
	if (text.includes('ERR_NAME_NOT_RESOLVED')) return '\nThe host name does not resolve.'
	if (text.includes('Timeout'))
		return '\nThe page did not finish loading in time; it may still be usable. Call browser_snapshot.'
	return ''
}

const start = defineBrowserTool({
	name: 'start',
	description:
		"Start this task's browser: a Chromium run by devflow, shared with the user, that keeps its cookies and logins for this task across sessions and reopens the page it showed last. Call it before browser_navigate or browser_snapshot. Starting a browser that is already running just reports its current page. The first start may download Chromium, which takes a minute.",
	input: z.object({}),
	run: (browser, ctx) =>
		browser.start(ctx.taskId).pipe(
			Effect.map((status) => success(describeStatus(status))),
			Effect.catch(failWith),
		),
})

const restart = defineBrowserTool({
	name: 'restart',
	description:
		"Restart this task's browser: close it if it runs, then start it again on the same profile (cookies, logins) and reopen the page it showed last. Call it after the browser crashed, or when it stopped responding or lost its connection to your dev server. A stopped browser just starts.",
	input: z.object({}),
	run: (browser, ctx) =>
		browser.restart(ctx.taskId).pipe(
			Effect.map((status) => success(describeStatus(status).replace('is running.', 'restarted and is running.'))),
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
				const before = page.diagnostics.cursor()
				const navigation = yield* onPage(ctx, `Opening ${target.url}`, () =>
					page.goto(target.url, NAVIGATION_TIMEOUT_MS),
				)
				return success(yield* describeNavigation(page, 'Opened', navigation, before))
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserCrashedError: failWith,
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
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserCrashedError: failWith,
					BrowserPageError: failWith,
				}),
			),
		),
})

interface KeptScreenshot {
	readonly artifactPath: string | undefined
	/** Why the screenshot was not kept, for the agent. */
	readonly note: string | null
}

/** Keeps the screenshot as a task artifact; a failure costs only the artifact, not the result. */
const keepScreenshot = (ctx: BrowserToolContext, jpeg: Uint8Array, pageUrl: string): Effect.Effect<KeptScreenshot> => {
	const store = ctx.screenshots
	if (!store) return Effect.succeed({ artifactPath: undefined, note: null })
	return Effect.tryPromise(() => store.save({ taskId: ctx.taskId, sessionId: ctx.sessionId, jpeg, pageUrl })).pipe(
		Effect.map((saved): KeptScreenshot => ({ artifactPath: saved.artifactPath, note: null })),
		Effect.catchCause((cause) =>
			Effect.logWarning('Could not keep a browser screenshot').pipe(
				Effect.annotateLogs({ taskId: ctx.taskId, cause }),
				Effect.as({
					artifactPath: undefined,
					note: "It could not be saved to the task's artifacts, so the user does not see it.",
				}),
			),
		),
	)
}

const screenshot = defineBrowserTool({
	name: 'screenshot',
	description:
		"Take a JPEG screenshot of the page in this task's browser and look at it: layout, styling, images, canvas. The user sees it in the conversation, and it is saved with the task. Prefer browser_snapshot for reading text and finding elements.",
	input: z.object({
		fullPage: z
			.boolean()
			.optional()
			.describe('Capture the whole page from the top (up to 4000 px tall) instead of only the viewport'),
	}),
	run: (browser, ctx, args) =>
		asAgent(
			browser,
			ctx,
			Effect.gen(function* () {
				const page = yield* browser.page(ctx.taskId)
				const fullPage = args.fullPage ?? false
				const shot = yield* Effect.tryPromise({
					try: () => page.screenshot({ fullPage, timeoutMs: SCREENSHOT_TIMEOUT_MS }),
					catch: (cause) =>
						new BrowserPageError({ taskId: ctx.taskId, action: 'Taking a screenshot', cause }),
				})
				const url = page.url()
				const { artifactPath, note } = yield* keepScreenshot(ctx, shot.jpeg, url)
				const caption = `Screenshot of ${url} (${shot.width}×${shot.height}${fullPage ? ', full page' : ''})`
				const result: BrowserToolResult = {
					isError: false,
					text: note ? `${caption}\n${note}` : caption,
					image: { jpegBase64: Buffer.from(shot.jpeg).toString('base64'), artifactPath },
				}
				return result
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserCrashedError: failWith,
					BrowserPageError: failWith,
				}),
			),
		),
})

/** Back, forward and reload: the agent waits for the page to load, as after browser_navigate. */
const historyTool = (
	name: 'back' | 'forward' | 'reload',
	description: string,
	verb: string,
	action: string,
	move: (page: BrowserPage) => Promise<BrowserNavigation | null>,
) =>
	defineBrowserTool({
		name,
		description,
		input: z.object({}),
		run: (browser, ctx) =>
			asAgent(
				browser,
				ctx,
				Effect.gen(function* () {
					const page = yield* browser.page(ctx.taskId)
					const before = page.diagnostics.cursor()
					const navigation = yield* onPage(ctx, action, () => move(page))
					if (navigation === null) {
						return failure(`There is no page to go ${name} to in this browser's history.`)
					}
					return success(yield* describeNavigation(page, verb, navigation, before))
				}).pipe(
					Effect.catchTags({
						BrowserNotRunningError: failWith,
						BrowserCrashedError: failWith,
						BrowserPageError: (error) =>
							Effect.succeed(failure(`${error.message}${navigationHint(error)}`)),
					}),
				),
			),
	})

const back = historyTool(
	'back',
	"Go back one page in this task's browser history, like the browser's Back button, and wait for the page to load.",
	'Went back to',
	'Going back',
	(page) => page.goBack(NAVIGATION_TIMEOUT_MS, 'load'),
)

const forward = historyTool(
	'forward',
	"Go forward one page in this task's browser history, like the browser's Forward button, and wait for the page to load.",
	'Went forward to',
	'Going forward',
	(page) => page.goForward(NAVIGATION_TIMEOUT_MS, 'load'),
)

const reload = historyTool(
	'reload',
	"Reload the page in this task's browser and wait for it to load, e.g. to pick up a change the dev server does not hot-reload.",
	'Reloaded',
	'Reloading',
	(page) => page.reload(NAVIGATION_TIMEOUT_MS, 'load'),
)

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`

const waitFor = defineBrowserTool({
	name: 'wait_for',
	description:
		"Wait in this task's browser until some text is visible on the page, until the page URL contains a string, or for a fixed time. Give exactly one of text, url or ms. Use it after an action whose result appears later, such as a toast or a redirect.",
	input: z
		.object({
			text: z.string().min(1).optional().describe('Wait until this text is visible on the page'),
			url: z.string().min(1).optional().describe('Wait until the page URL contains this, e.g. /dashboard'),
			ms: z
				.number()
				.int()
				.min(1)
				.max(WAIT_FOR_MAX_MS)
				.optional()
				.describe('Wait this many milliseconds, at most 30000'),
			timeoutMs: z
				.number()
				.int()
				.min(100)
				.max(WAIT_FOR_MAX_MS)
				.optional()
				.describe('How long to wait for text or url before giving up; 10000 if not given'),
		})
		.refine((args) => [args.text, args.url, args.ms].filter((value) => value !== undefined).length === 1, {
			message: 'Give exactly one of text, url or ms.',
		}),
	run: (browser, ctx, args) =>
		asAgent(
			browser,
			ctx,
			Effect.gen(function* () {
				const page = yield* browser.page(ctx.taskId)
				if (args.ms !== undefined) {
					yield* Effect.sleep(args.ms)
					return success(`Waited ${args.ms} ms. The page is ${page.url()}.`)
				}
				const timeoutMs = args.timeoutMs ?? WAIT_FOR_DEFAULT_TIMEOUT_MS
				const condition = args.text !== undefined ? { text: args.text } : { url: args.url ?? '' }
				const what = 'text' in condition ? `"${condition.text}"` : `a URL containing "${condition.url}"`
				const outcome = yield* onPage(ctx, `Waiting for ${what}`, () =>
					page.waitFor(condition, timeoutMs),
				).pipe(
					Effect.as<'found' | 'timeout'>('found'),
					Effect.catchIf(
						(error) => isTimeout(error.cause),
						() => Effect.succeed<'found' | 'timeout'>('timeout'),
					),
				)
				if (outcome === 'timeout') {
					return failure(
						'text' in condition
							? `${what} did not appear within ${seconds(timeoutMs)}. The page is ${page.url()}; call browser_snapshot to see what it shows.`
							: `The URL did not come to contain "${condition.url}" within ${seconds(timeoutMs)}. The page is ${page.url()}.`,
					)
				}
				return success(
					'text' in condition
						? `${what} is on the page (${page.url()}).`
						: `The page is ${page.url()}, which contains "${condition.url}".`,
				)
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserCrashedError: failWith,
					BrowserPageError: failPage,
				}),
			),
		),
})

const consoleTool = defineBrowserTool({
	name: 'console',
	description:
		"Read the console of this task's browser: errors, uncaught exceptions, warnings and logs, numbered, with a marker where each page started loading. Messages are kept across pages (the last 500). Pass since with the number a previous call ended on to read only newer messages.",
	input: z.object({
		since: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.describe('Only messages numbered above this; a previous result ends with the latest number'),
	}),
	run: (browser, ctx, args) =>
		browser.page(ctx.taskId).pipe(
			Effect.map((page) => success(formatConsole(page.diagnostics, args.since))),
			Effect.catchTags({ BrowserNotRunningError: failWith, BrowserCrashedError: failWith }),
		),
})

const network = defineBrowserTool({
	name: 'network',
	description:
		"List the requests this task's browser made, newest last, with method, URL, HTTP status or network error, and resource type (the last 500 are kept). Pass failedOnly to list only the requests that failed or got an HTTP error status.",
	input: z.object({
		failedOnly: z.boolean().optional().describe('Only requests that failed or got a 4xx/5xx status'),
	}),
	run: (browser, ctx, args) =>
		browser.page(ctx.taskId).pipe(
			Effect.map((page) => success(formatNetwork(page.diagnostics, args.failedOnly ?? false))),
			Effect.catchTags({ BrowserNotRunningError: failWith, BrowserCrashedError: failWith }),
		),
})

const RefSchema = z
	.string()
	.regex(SNAPSHOT_REF_PATTERN, 'Refs look like e12, as browser_snapshot marks them: [ref=e12].')
	.describe('The element ref from the latest browser_snapshot, e.g. e12')

/** How a result names an element: as the snapshot did, with its ref, which the thread shows. */
const subject = (element: string | null, ref: string) => (element ? `${element} [ref=${ref}]` : ref)

/**
 * Runs an action on the page and reports it: what was done, the page it led to, and the console
 * errors and failed requests it caused.
 */
const actOnPage = (
	browser: BrowserServiceShape,
	ctx: BrowserToolContext,
	label: string,
	action: BrowserPageAction,
	done: (result: BrowserActionResult) => string,
) =>
	asAgent(
		browser,
		ctx,
		Effect.gen(function* () {
			const page = yield* browser.page(ctx.taskId)
			const url = page.url()
			const before = page.diagnostics.cursor()
			const result = yield* onPage(ctx, label, () => page.act(action, ACTION_TIMEOUT_MS))
			return success(yield* describeAfterAction(page, done(result), url, before))
		}).pipe(
			Effect.catchTags({
				BrowserNotRunningError: failWith,
				BrowserCrashedError: failWith,
				BrowserPageError: failPage,
			}),
		),
	)

const describeAfterAction = (page: BrowserPage, done: string, urlBefore: string, before: DiagnosticsCursor) =>
	Effect.gen(function* () {
		const lines = [done]
		const url = page.url()
		const navigated = url !== urlBefore
		if (navigated) lines.push(`The page is now ${url} (${(yield* pageTitle(page)) || 'untitled'}).`)
		const trouble = troubleHint(page.diagnostics.countSince(before))
		if (trouble) lines.push(trouble)
		lines.push(
			navigated
				? 'Refs from earlier snapshots no longer apply; call browser_snapshot to read the new page.'
				: 'Call browser_snapshot to see the result.',
		)
		return lines.join('\n')
	})

const click = defineBrowserTool({
	name: 'click',
	description:
		"Click an element in this task's browser, by its ref from the latest browser_snapshot. Waits for the element to be visible and enabled, and for a page the click opens to load.",
	input: z.object({ ref: RefSchema }),
	run: (browser, ctx, args) =>
		actOnPage(
			browser,
			ctx,
			`Clicking ${args.ref}`,
			{ type: 'click', ref: args.ref },
			({ element }) => `Clicked ${subject(element, args.ref)}`,
		),
})

const type = defineBrowserTool({
	name: 'type',
	description:
		"Type text into a field in this task's browser, by its ref from the latest browser_snapshot. Replaces what the field holds. Set submit to press Enter afterwards, e.g. to submit a form.",
	input: z.object({
		ref: RefSchema,
		text: z.string().max(100_000).describe('The text the field should hold'),
		submit: z.boolean().optional().describe('Press Enter after typing'),
	}),
	run: (browser, ctx, args) =>
		actOnPage(
			browser,
			ctx,
			`Typing into ${args.ref}`,
			{ type: 'type', ref: args.ref, text: args.text, submit: args.submit ?? false },
			({ element }) => `Typed into ${subject(element, args.ref)}${args.submit ? ' and pressed Enter' : ''}`,
		),
})

const press = defineBrowserTool({
	name: 'press',
	description:
		"Press a key in this task's browser, on whatever has focus: Enter, Escape, Tab, ArrowDown, a character, or a combination such as Control+A or Shift+Tab.",
	input: z.object({
		key: z
			.string()
			.min(1)
			.max(64)
			.describe('A key name (Enter, Escape, ArrowLeft, a) or a combination (Control+A)'),
	}),
	run: (browser, ctx, args) =>
		actOnPage(browser, ctx, `Pressing ${args.key}`, { type: 'press', key: args.key }, () => `Pressed ${args.key}`),
})

const select = defineBrowserTool({
	name: 'select',
	description:
		"Choose an option of a <select> in this task's browser, by the select's ref from the latest browser_snapshot and the option's value or label.",
	input: z.object({
		ref: RefSchema,
		value: z.string().describe("The option's value or its visible label"),
	}),
	run: (browser, ctx, args) =>
		actOnPage(
			browser,
			ctx,
			`Selecting "${args.value}" in ${args.ref}`,
			{ type: 'select', ref: args.ref, value: args.value },
			({ element, selected }) =>
				`Selected ${(selected?.length ? selected : [args.value]).map((value) => `"${value}"`).join(', ')} in ${subject(element, args.ref)}`,
		),
})

const hover = defineBrowserTool({
	name: 'hover',
	description:
		"Move the mouse over an element in this task's browser, by its ref from the latest browser_snapshot, e.g. to open a menu or show a tooltip.",
	input: z.object({ ref: RefSchema }),
	run: (browser, ctx, args) =>
		actOnPage(
			browser,
			ctx,
			`Hovering over ${args.ref}`,
			{ type: 'hover', ref: args.ref },
			({ element }) => `Hovered over ${subject(element, args.ref)}`,
		),
})

const resize = defineBrowserTool({
	name: 'resize',
	description:
		"Resize the viewport of this task's browser, in CSS pixels, e.g. 390×844 to check a phone layout. It stays that size until resized again or the browser stops.",
	input: z.object({
		width: z
			.number()
			.int()
			.min(VIEWPORT_LIMITS.minWidth)
			.max(VIEWPORT_LIMITS.maxWidth)
			.describe('Width in CSS pixels'),
		height: z
			.number()
			.int()
			.min(VIEWPORT_LIMITS.minHeight)
			.max(VIEWPORT_LIMITS.maxHeight)
			.describe('Height in CSS pixels'),
	}),
	run: (browser, ctx, args) =>
		asAgent(
			browser,
			ctx,
			Effect.gen(function* () {
				const page = yield* browser.page(ctx.taskId)
				const before = page.viewport()
				yield* onPage(ctx, 'Resizing the viewport', () =>
					page.resize({ width: args.width, height: args.height }),
				)
				return success(
					`Resized the viewport from ${before.width}×${before.height} to ${args.width}×${args.height}.`,
				)
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserCrashedError: failWith,
					BrowserPageError: failPage,
				}),
			),
		),
})

/** An evaluate result as the agent reads it: JSON where it can be, cut to a readable length. */
export function formatEvaluateResult(value: unknown): string {
	const text = serializeValue(value)
	return text.length > EVALUATE_RESULT_MAX_CHARS
		? `${text.slice(0, EVALUATE_RESULT_MAX_CHARS)}\n… (result truncated at ${EVALUATE_RESULT_MAX_CHARS} characters)`
		: text
}

function serializeValue(value: unknown): string {
	if (value === undefined) return 'undefined'
	if (typeof value === 'bigint') return `${value}n`
	try {
		const json = JSON.stringify(value, null, 2)
		if (json !== undefined) return json
	} catch {
		// A circular value: say what it is instead.
	}
	return `(a ${typeof value} that does not serialize to JSON)`
}

const evaluate = defineBrowserTool({
	name: 'evaluate',
	description:
		"Evaluate a JavaScript expression in the page of this task's browser and return its value as JSON, e.g. `document.title`, `localStorage.getItem('token')` or `(async () => { const r = await fetch('/api/me'); return r.status })()`. A promise is awaited, for up to 10 s. DOM nodes and functions do not serialize; return the data you need from them instead. Prefer browser_snapshot for reading the page.",
	input: z.object({
		expression: z.string().min(1).max(100_000).describe('The JavaScript expression to evaluate'),
	}),
	run: (browser, ctx, args) =>
		asAgent(
			browser,
			ctx,
			Effect.gen(function* () {
				const page = yield* browser.page(ctx.taskId)
				const value = yield* onPage(ctx, 'Evaluating the expression', () =>
					page.evaluate(args.expression),
				).pipe(Effect.timeoutOption(EVALUATE_TIMEOUT_MS))
				if (Option.isNone(value)) {
					return failure(
						`The expression did not finish within ${seconds(EVALUATE_TIMEOUT_MS)}. If it awaits something, check that it ever settles.`,
					)
				}
				return success(formatEvaluateResult(value.value))
			}).pipe(
				Effect.catchTags({
					BrowserNotRunningError: failWith,
					BrowserCrashedError: failWith,
					BrowserPageError: failPage,
				}),
			),
		),
})

export const BROWSER_TOOLS: ReadonlyArray<BrowserTool> = [
	start,
	restart,
	stop,
	status,
	navigate,
	back,
	forward,
	reload,
	waitFor,
	snapshot,
	screenshot,
	consoleTool,
	network,
	click,
	type,
	press,
	select,
	hover,
	resize,
	evaluate,
]
