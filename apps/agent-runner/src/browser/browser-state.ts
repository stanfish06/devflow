/**
 * What a task browser resumes from: `DEVFLOW_HOME/browser/<taskId>/state.json`, next to the
 * profile. The profile keeps cookies and storage; this file keeps the last page the browser showed
 * and its viewport, so a start after a stop, a crash or a daemon restart reopens that page at that
 * size.
 *
 * Only pages worth reopening are recorded: http(s) URLs. A Chromium error page (a dev server that
 * was down) or about:blank leaves the last real page in place.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import * as z from 'zod'

import { BROWSER_VIEWPORT_LIMITS as LIMITS, type BrowserViewport } from './browser-launcher'
import { stateFile } from './browser-paths'

/** A saved viewport outside what browser_resize accepts is ignored. */
const ViewportSchema = z.object({
	width: z.number().int().min(LIMITS.minWidth).max(LIMITS.maxWidth),
	height: z.number().int().min(LIMITS.minHeight).max(LIMITS.maxHeight),
})

const BrowserStateFileSchema = z.object({
	lastUrl: z.string().max(8_192).optional().catch(undefined),
	viewport: ViewportSchema.optional().catch(undefined),
})

export interface BrowserResumeState {
	readonly lastUrl?: string | undefined
	readonly viewport?: BrowserViewport | undefined
}

/** Whether a page is one the browser should reopen on its next start. */
export function isResumableUrl(url: string): boolean {
	try {
		const { protocol } = new URL(url)
		return protocol === 'http:' || protocol === 'https:'
	} catch {
		return false
	}
}

/** The task's saved state; empty when there is none or it cannot be read. */
export async function readBrowserState(home: string, taskId: string): Promise<BrowserResumeState> {
	let raw: string
	try {
		raw = await readFile(stateFile(home, taskId), 'utf8')
	} catch {
		return {}
	}
	try {
		const parsed = BrowserStateFileSchema.safeParse(JSON.parse(raw))
		if (!parsed.success) return {}
		const { lastUrl, viewport } = parsed.data
		return {
			lastUrl: lastUrl !== undefined && isResumableUrl(lastUrl) ? lastUrl : undefined,
			viewport,
		}
	} catch {
		return {}
	}
}

/**
 * Records the page and viewport. A URL that is not worth reopening keeps the one already saved.
 * The file is replaced whole, so a crash mid-write leaves the old state, never half a file.
 */
export async function writeBrowserState(
	home: string,
	taskId: string,
	next: { readonly url: string; readonly viewport: BrowserViewport },
): Promise<void> {
	const path = stateFile(home, taskId)
	const lastUrl = isResumableUrl(next.url) ? next.url : (await readBrowserState(home, taskId)).lastUrl
	const viewport = ViewportSchema.safeParse(next.viewport).success ? next.viewport : undefined
	const body = `${JSON.stringify({ lastUrl, viewport }, null, 2)}\n`
	await mkdir(dirname(path), { recursive: true })
	const temporary = `${path}.${process.pid}.tmp`
	await writeFile(temporary, body, { mode: 0o600 })
	await rename(temporary, path)
}
