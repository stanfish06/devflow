/**
 * AI snapshots: Playwright's accessibility snapshot in "ai" mode, where every interactive element
 * carries a `[ref=eN]` marker (`fNeM` inside iframes). A ref resolves against the latest snapshot
 * of its frame, so action tools take a ref from the snapshot the agent just read.
 */
import type { Locator, Page } from 'playwright-core'

/** Keeps a huge page from filling the agent's context; MCP results are capped at about 25k tokens. */
export const SNAPSHOT_MAX_CHARS = 60_000

export const SNAPSHOT_REF_PATTERN = /^(?:f\d+)?e\d+$/

export function isSnapshotRef(ref: string): boolean {
	return SNAPSHOT_REF_PATTERN.test(ref)
}

/**
 * A ref the page cannot resolve: not a ref at all, or one whose element is gone. Refs resolve only
 * against the latest snapshot, and only while its element is still in the page, so a navigation,
 * a re-render or a newer snapshot leaves the old refs stale.
 */
export class ElementRefError extends Error {
	readonly ref: string

	constructor(ref: string, message: string) {
		super(message)
		this.name = 'ElementRefError'
		this.ref = ref
	}
}

export const staleRefError = (ref: string) =>
	new ElementRefError(ref, `Element ref ${ref} is stale. Call browser_snapshot again.`)

export function takeAiSnapshot(page: Page, timeoutMs: number): Promise<string> {
	return page.ariaSnapshot({ mode: 'ai', timeout: timeoutMs })
}

/** The element behind a ref from the latest snapshot. */
export function locatorForRef(page: Page, ref: string): Locator {
	if (!isSnapshotRef(ref)) throw new ElementRefError(ref, `"${ref}" is not an element ref. Refs look like e12.`)
	return page.getByRef(ref)
}

/**
 * The element behind a ref, checked first: an action on a ref that resolves to nothing would
 * otherwise wait out its whole timeout before failing.
 */
export async function resolveRef(page: Page, ref: string): Promise<Locator> {
	const locator = locatorForRef(page, ref)
	let count: number
	try {
		count = await locator.count()
	} catch (error) {
		// After a few navigations Playwright names refs by frame (`f1e8`); once that document is
		// gone, the ref names a frame that no longer exists, which is just as stale.
		if (error instanceof Error && error.name !== 'TargetClosedError' && INVALID_FRAME_REF.test(error.message))
			throw staleRefError(ref)
		throw error
	}
	if (count === 0) throw staleRefError(ref)
	return locator
}

const INVALID_FRAME_REF = /Invalid frame in aria-ref selector/

const DESCRIPTION_MAX_CHARS = 100

/**
 * How the snapshot named a ref's element, e.g. `button "Sign up"`, or null when it does not list
 * the ref. Taken from the snapshot text rather than the page, since snapshotting an element would
 * replace the snapshot the refs resolve against.
 */
export function describeRef(snapshot: string, ref: string): string | null {
	const marker = `[ref=${ref}]`
	for (const line of snapshot.split('\n')) {
		const at = line.indexOf(marker)
		if (at < 0) continue
		const description = line.slice(0, at).trim().replace(/^- /, '').trim()
		if (description === '') return null
		return description.length > DESCRIPTION_MAX_CHARS
			? `${description.slice(0, DESCRIPTION_MAX_CHARS)}…`
			: description
	}
	return null
}

export interface PageSnapshot {
	readonly url: string
	readonly title: string
	readonly snapshot: string
}

/** The snapshot as the agent reads it: page identity first, then the tree. */
export function formatSnapshot(page: PageSnapshot): string {
	const tree =
		page.snapshot.length > SNAPSHOT_MAX_CHARS
			? `${page.snapshot.slice(0, SNAPSHOT_MAX_CHARS)}\n… (snapshot truncated at ${SNAPSHOT_MAX_CHARS} characters)`
			: page.snapshot
	return [
		`Page: ${page.title || '(untitled)'}`,
		`URL: ${page.url}`,
		'Elements are marked [ref=eN]; a ref stays valid until the next snapshot.',
		'```yaml',
		tree.trim() === '' ? '# (the page has no accessible content)' : tree,
		'```',
	].join('\n')
}
