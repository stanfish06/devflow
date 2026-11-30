/**
 * What the task browser's page reported while it ran: console messages (uncaught exceptions
 * included) and finished requests. Both are kept in bounded buffers, so a chatty page cannot grow
 * the daemon, and numbered, so the agent can read only what is new (`browser_console` with
 * `since`).
 *
 * The counts for the pane's footer cover the current page: they start again when the main frame
 * loads a new document, as a browser's devtools console does.
 */
import type { BrowserDiagnostics } from '@devflow/api-contract/lib/browser'

export type { BrowserDiagnostics } from '@devflow/api-contract/lib/browser'

export const CONSOLE_BUFFER_SIZE = 500
export const REQUEST_BUFFER_SIZE = 500
/** A single message or URL is cut here when it is recorded. */
export const ENTRY_TEXT_MAX_CHARS = 4_000

export type ConsoleLevel = 'error' | 'warning' | 'info' | 'log' | 'debug'

export interface ConsoleEntry {
	readonly id: number
	/**
	 * `console`: the page logged it. `exception`: an uncaught exception. `navigation`: the main
	 * frame started loading `text`, a marker between pages.
	 */
	readonly kind: 'console' | 'exception' | 'navigation'
	readonly level: ConsoleLevel
	readonly text: string
	/** Where the page logged it, `url:line`, when the page says. */
	readonly location: string | null
}

export interface ConsoleMessage {
	readonly level: ConsoleLevel
	readonly text: string
	readonly location?: string | null
}

export interface RequestEntry {
	readonly id: number
	readonly method: string
	readonly url: string
	/** Playwright's resource type: document, script, fetch, xhr, image, … */
	readonly resourceType: string
	/** The HTTP status, or null when no response arrived. */
	readonly status: number | null
	/** Why the request failed (`net::ERR_CONNECTION_REFUSED`), or null when it finished. */
	readonly failure: string | null
}

/** A point in the buffers, to count what was recorded after it. */
export interface DiagnosticsCursor {
	readonly console: number
	readonly requests: number
}

/**
 * Chromium cancels a page's requests when it navigates away, and pages abort their own fetches;
 * neither is a failure worth reporting.
 */
const isCancelled = (failure: string | null) => failure !== null && failure.includes('ERR_ABORTED')

/** A request that failed or got an HTTP error status. */
export function isFailedRequest(entry: RequestEntry): boolean {
	if (entry.failure !== null) return !isCancelled(entry.failure)
	return entry.status !== null && entry.status >= 400
}

const isConsoleError = (entry: ConsoleEntry) => entry.kind !== 'navigation' && entry.level === 'error'

/** Console API types (`message.type()`) as the five levels the agent reads. */
export function consoleLevel(type: string): ConsoleLevel {
	switch (type) {
		case 'error':
		case 'assert':
			return 'error'
		case 'warning':
			return 'warning'
		case 'info':
			return 'info'
		case 'debug':
			return 'debug'
		default:
			return 'log'
	}
}

const clip = (text: string, max = ENTRY_TEXT_MAX_CHARS) => (text.length > max ? `${text.slice(0, max)}…` : text)

function push<T>(buffer: T[], entry: T, cap: number) {
	buffer.push(entry)
	if (buffer.length > cap) buffer.splice(0, buffer.length - cap)
}

export interface PageDiagnosticsOptions {
	readonly consoleBufferSize?: number
	readonly requestBufferSize?: number
}

export class PageDiagnostics {
	private readonly consoleEntries: ConsoleEntry[] = []
	private readonly requestEntries: RequestEntry[] = []
	private consoleId = 0
	private requestId = 0
	private pageCounts: BrowserDiagnostics = { consoleErrors: 0, failedRequests: 0 }
	private readonly listeners = new Set<() => void>()
	private readonly consoleCap: number
	private readonly requestCap: number

	constructor(options: PageDiagnosticsOptions = {}) {
		this.consoleCap = options.consoleBufferSize ?? CONSOLE_BUFFER_SIZE
		this.requestCap = options.requestBufferSize ?? REQUEST_BUFFER_SIZE
	}

	recordConsole(message: ConsoleMessage) {
		this.addConsole({
			kind: 'console',
			level: message.level,
			text: message.text,
			location: message.location ?? null,
		})
	}

	recordException(text: string) {
		this.addConsole({ kind: 'exception', level: 'error', text, location: null })
	}

	/** The main frame started loading a new document: the footer counts start again. */
	recordNavigation(url: string) {
		this.addConsole({ kind: 'navigation', level: 'info', text: url, location: null })
		const hadTrouble = this.pageCounts.consoleErrors > 0 || this.pageCounts.failedRequests > 0
		this.pageCounts = { consoleErrors: 0, failedRequests: 0 }
		if (hadTrouble) this.changed()
	}

	recordRequest(request: Omit<RequestEntry, 'id'>) {
		this.requestId += 1
		const entry: RequestEntry = { ...request, id: this.requestId, url: clip(request.url) }
		push(this.requestEntries, entry, this.requestCap)
		if (!isFailedRequest(entry)) return
		this.pageCounts = { ...this.pageCounts, failedRequests: this.pageCounts.failedRequests + 1 }
		this.changed()
	}

	/** Console errors and failed requests on the current page. */
	counts(): BrowserDiagnostics {
		return this.pageCounts
	}

	cursor(): DiagnosticsCursor {
		return { console: this.consoleId, requests: this.requestId }
	}

	/** Console errors and failed requests recorded after `cursor`, that are still buffered. */
	countSince(cursor: DiagnosticsCursor): BrowserDiagnostics {
		return {
			consoleErrors: this.consoleEntries.filter((entry) => entry.id > cursor.console && isConsoleError(entry))
				.length,
			failedRequests: this.requestEntries.filter((entry) => entry.id > cursor.requests && isFailedRequest(entry))
				.length,
		}
	}

	/** Buffered console entries numbered above `since`, oldest first. */
	consoleMessages(since = 0): ConsoleEntry[] {
		return this.consoleEntries.filter((entry) => entry.id > since)
	}

	/** Buffered requests, oldest first; with `failedOnly`, those that failed or got an HTTP error. */
	requests(options: { readonly failedOnly?: boolean } = {}): RequestEntry[] {
		return options.failedOnly ? this.requestEntries.filter(isFailedRequest) : [...this.requestEntries]
	}

	/** The newest console entry's number, 0 before any. */
	lastConsoleId(): number {
		return this.consoleId
	}

	/** Calls the listener when the current page's counts change; returns an unsubscribe. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	private addConsole(entry: Omit<ConsoleEntry, 'id'>) {
		this.consoleId += 1
		const recorded: ConsoleEntry = {
			...entry,
			id: this.consoleId,
			text: clip(entry.text),
			location: entry.location === null ? null : clip(entry.location, 500),
		}
		push(this.consoleEntries, recorded, this.consoleCap)
		if (!isConsoleError(recorded)) return
		this.pageCounts = { ...this.pageCounts, consoleErrors: this.pageCounts.consoleErrors + 1 }
		this.changed()
	}

	private changed() {
		for (const listener of this.listeners) listener()
	}
}

/** The most entries one `browser_console` or `browser_network` result lists. */
export const DIAGNOSTICS_RESULT_MAX_ENTRIES = 100
/** A message in a result is cut here; the buffer keeps more. */
const RESULT_TEXT_MAX_CHARS = 1_000

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** "2 console errors and 1 failed request", or null when there are neither. */
export function describeTrouble(counts: BrowserDiagnostics): string | null {
	const parts = [
		counts.consoleErrors > 0 ? plural(counts.consoleErrors, 'console error') : null,
		counts.failedRequests > 0 ? plural(counts.failedRequests, 'failed request') : null,
	].filter((part): part is string => part !== null)
	return parts.length === 0 ? null : parts.join(' and ')
}

/** The trouble a navigation or action caused, as a line that points at the tools to read it. */
export function troubleHint(counts: BrowserDiagnostics): string | null {
	const trouble = describeTrouble(counts)
	if (trouble === null) return null
	const tools = [
		counts.consoleErrors > 0 ? 'browser_console' : null,
		counts.failedRequests > 0 ? 'browser_network' : null,
	].filter((tool): tool is string => tool !== null)
	return `The page reported ${trouble}; call ${tools.join(' or ')} to read them.`
}

function formatConsoleEntry(entry: ConsoleEntry): string {
	if (entry.kind === 'navigation') return `#${entry.id} --- loaded ${entry.text} ---`
	const label = entry.kind === 'exception' ? 'uncaught' : entry.level
	const text = clip(entry.text, RESULT_TEXT_MAX_CHARS)
	return `#${entry.id} [${label}] ${text}${entry.location ? ` (${entry.location})` : ''}`
}

/** The `browser_console` result. */
export function formatConsole(diagnostics: PageDiagnostics, since: number | undefined): string {
	const all = diagnostics.consoleMessages(since ?? 0)
	const last = diagnostics.lastConsoleId()
	const counts = diagnostics.counts()
	const header = `Console errors on the current page: ${counts.consoleErrors}.`
	if (all.length === 0) {
		const none = since === undefined ? 'The page has logged nothing yet.' : `No messages after #${since}.`
		return `${header}\n${none}`
	}
	const shown = all.slice(-DIAGNOSTICS_RESULT_MAX_ENTRIES)
	const lines = [header]
	if (shown.length < all.length) lines.push(`(${all.length - shown.length} earlier messages omitted)`)
	lines.push(
		...shown.map(formatConsoleEntry),
		`Latest message: #${last}. Pass since: ${last} to read only newer ones.`,
	)
	return lines.join('\n')
}

function formatRequestEntry(entry: RequestEntry): string {
	const outcome =
		entry.failure !== null
			? isCancelled(entry.failure)
				? 'cancelled'
				: clip(entry.failure, 200)
			: entry.status === null
				? 'no response'
				: String(entry.status)
	return `#${entry.id} ${entry.method} ${clip(entry.url, 500)} → ${outcome} (${entry.resourceType})`
}

/** The `browser_network` result. */
export function formatNetwork(diagnostics: PageDiagnostics, failedOnly: boolean): string {
	const all = diagnostics.requests({ failedOnly })
	const header = `Failed requests on the current page: ${diagnostics.counts().failedRequests}.`
	if (all.length === 0) {
		return `${header}\n${failedOnly ? 'No request has failed.' : 'The page has made no requests yet.'}`
	}
	const shown = all.slice(-DIAGNOSTICS_RESULT_MAX_ENTRIES)
	const lines = [header]
	if (shown.length < all.length) lines.push(`(${all.length - shown.length} earlier requests omitted)`)
	lines.push(...shown.map(formatRequestEntry))
	return lines.join('\n')
}
