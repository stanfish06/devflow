/**
 * The task browser as the web sees it: one `browser.watch` subscription per task, shared by every
 * component that shows it (the sidebar's Browser row and the pane), and the user's commands.
 *
 * Status changes re-render; frames do not. A frame goes straight to its listeners (the pane's
 * canvas), so the sidebar row is not redrawn several times a second.
 */
import type { BrowserCommand, BrowserEvent, BrowserFrameEvent, BrowserStatus } from '@devflow/api-contract/lib/browser'
import { ORPCError } from '@orpc/client'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

import { type ApiClient, useApi } from '@/orpc/client'

export type { BrowserStatus } from '@devflow/api-contract/lib/browser'
export type BrowserFrame = BrowserFrameEvent

export interface TaskBrowserView {
	/** The last known status; null until the first event arrives. */
	readonly status: BrowserStatus | null
	/** False while the watch reconnects; the status may be stale meanwhile. */
	readonly connected: boolean
	/** The task is gone or no longer shared with this user, so there is nothing to watch. */
	readonly unavailable: boolean
}

const INITIAL: TaskBrowserView = { status: null, connected: false, unavailable: false }
/** A feed outlives its last watcher this long, so re-mounts and quick view switches reuse it. */
const LINGER_MS = 1_500
const MAX_RETRY_MS = 15_000

interface Feed {
	view: TaskBrowserView
	frame: BrowserFrame | null
	readonly viewListeners: Set<() => void>
	readonly frameListeners: Set<(frame: BrowserFrame) => void>
	refs: number
	readonly controller: AbortController
	closeTimer: ReturnType<typeof setTimeout> | null
}

const feeds = new Map<string, Feed>()

function setView(feed: Feed, next: Partial<TaskBrowserView>) {
	feed.view = { ...feed.view, ...next }
	for (const listener of feed.viewListeners) listener()
}

function apply(feed: Feed, event: BrowserEvent) {
	if (event.type === 'status') {
		// A browser that stopped or is starting again has no current frame; its next run counts anew.
		if (event.status.state !== 'running') feed.frame = null
		setView(feed, { status: event.status, connected: true })
		return
	}
	if (feed.frame !== null && event.seq <= feed.frame.seq) return
	feed.frame = event
	for (const listener of feed.frameListeners) listener(event)
}

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms)
		signal.addEventListener(
			'abort',
			() => {
				clearTimeout(timer)
				resolve()
			},
			{ once: true },
		)
	})

/** Access errors end the watch; anything else (network, API restart) reconnects with backoff. */
const isFinal = (error: unknown) =>
	error instanceof ORPCError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')

async function run(feed: Feed, client: ApiClient, taskId: string) {
	const { signal } = feed.controller
	let failures = 0
	while (!signal.aborted) {
		try {
			const events = await client.browser.watch({ taskId }, { signal, context: { silent: true } })
			for await (const event of events) {
				failures = 0
				apply(feed, event)
			}
		} catch (error) {
			if (signal.aborted) return
			if (isFinal(error)) {
				setView(feed, { connected: false, unavailable: true })
				return
			}
		}
		if (signal.aborted) return
		setView(feed, { connected: false })
		failures += 1
		await sleep(Math.min(1_000 * 2 ** (failures - 1), MAX_RETRY_MS), signal)
	}
}

function acquire(taskId: string, client: ApiClient): Feed {
	let feed = feeds.get(taskId)
	if (feed === undefined) {
		feed = {
			view: INITIAL,
			frame: null,
			viewListeners: new Set(),
			frameListeners: new Set(),
			refs: 0,
			controller: new AbortController(),
			closeTimer: null,
		}
		feeds.set(taskId, feed)
		void run(feed, client, taskId)
	}
	if (feed.closeTimer !== null) {
		clearTimeout(feed.closeTimer)
		feed.closeTimer = null
	}
	feed.refs += 1
	return feed
}

function release(taskId: string, feed: Feed) {
	feed.refs -= 1
	if (feed.refs > 0) return
	feed.closeTimer = setTimeout(() => {
		if (feed.refs > 0) return
		feed.controller.abort()
		if (feeds.get(taskId) === feed) feeds.delete(taskId)
	}, LINGER_MS)
}

/** The task browser's status, and a way to send it the user's commands. */
export function useTaskBrowser(taskId: string) {
	const { client } = useApi()
	const subscribe = useCallback(
		(listener: () => void) => {
			const feed = acquire(taskId, client)
			feed.viewListeners.add(listener)
			return () => {
				feed.viewListeners.delete(listener)
				release(taskId, feed)
			}
		},
		[taskId, client],
	)
	const view = useSyncExternalStore(subscribe, () => feeds.get(taskId)?.view ?? INITIAL)
	/** True when a daemon took the command; false when the task's host is not connected. */
	const send = useCallback(
		async (command: BrowserCommand) => (await client.browser.command({ taskId, command })).delivered,
		[taskId, client],
	)
	return { ...view, send }
}

/** Calls `onFrame` with the current frame, then with each newer one, without re-rendering. */
export function useTaskBrowserFrames(taskId: string, onFrame: (frame: BrowserFrame) => void) {
	const { client } = useApi()
	const latest = useRef(onFrame)
	latest.current = onFrame
	useEffect(() => {
		const feed = acquire(taskId, client)
		const listener = (frame: BrowserFrame) => latest.current(frame)
		feed.frameListeners.add(listener)
		if (feed.frame !== null) listener(feed.frame)
		return () => {
			feed.frameListeners.delete(listener)
			release(taskId, feed)
		}
	}, [taskId, client])
}

/** For tests: forget every feed, aborting their watches. */
export function resetTaskBrowserFeeds() {
	for (const feed of feeds.values()) {
		if (feed.closeTimer !== null) clearTimeout(feed.closeTimer)
		feed.controller.abort()
	}
	feeds.clear()
}
