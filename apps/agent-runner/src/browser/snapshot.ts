/**
 * AI snapshots: Playwright's accessibility snapshot in "ai" mode, where every interactive element
 * carries a `[ref=eN]` marker (`fNeM` inside iframes). A ref resolves against the latest snapshot
 * of its frame, so action tools take a ref from the snapshot the agent just read.
 */
import type { Locator, Page } from 'playwright-core'

/** Keeps a huge page from filling the agent's context; MCP results are capped at about 25k tokens. */
export const SNAPSHOT_MAX_CHARS = 60_000

const REF_PATTERN = /^(?:f\d+)?e\d+$/

export function isSnapshotRef(ref: string): boolean {
	return REF_PATTERN.test(ref)
}

export function takeAiSnapshot(page: Page, timeoutMs: number): Promise<string> {
	return page.ariaSnapshot({ mode: 'ai', timeout: timeoutMs })
}

/** The element behind a ref from the latest snapshot. */
export function locatorForRef(page: Page, ref: string): Locator {
	if (!isSnapshotRef(ref)) throw new Error(`"${ref}" is not an element ref. Refs look like e12.`)
	return page.getByRef(ref)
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
