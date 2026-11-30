/**
 * The task browser as the web sees it: one `browser.watch` subscription per task, shared by every
 * component that shows it (the sidebar's Browser row and the pane), and the user's commands.
 *
 * Status changes re-render; frames do not. A frame goes straight to its listeners (the pane's
 * canvas), so the sidebar row is not redrawn several times a second.
 */
import {
	BROWSER_INPUT_BATCH_MAX,
	BROWSER_MODIFIER,
	type BrowserCommand,
	type BrowserDriver,
	type BrowserEvent,
	type BrowserFrameEvent,
	type BrowserInputEvent,
	type BrowserStatus,
} from '@devflow/api-contract/lib/browser'
import { ORPCError } from '@orpc/client'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

import { type ApiClient, useApi } from '@/orpc/client'

export type { BrowserDriver, BrowserInputEvent, BrowserStatus } from '@devflow/api-contract/lib/browser'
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
	/**
	 * True when a daemon took the command; false when the task's host is not connected. A silent
	 * command's failure shows no error to the user (input the user keeps producing anyway).
	 */
	const send = useCallback(
		async (command: BrowserCommand, options?: { readonly silent?: boolean }) => {
			const input = { taskId, command }
			const result = options?.silent
				? await client.browser.command(input, { context: { silent: true } })
				: await client.browser.command(input)
			return result.delivered
		},
		[taskId, client],
	)
	return { ...view, send }
}

const IDLE: BrowserDriver = { kind: 'idle' }

/** Who drives the task browser; a status without a driver (or a stopped browser) is idle. */
export function browserDriver(status: BrowserStatus | null): BrowserDriver {
	return status?.state === 'running' ? (status.driver ?? IDLE) : IDLE
}

export function agentName(agent: 'claude' | 'codex') {
	return agent === 'claude' ? 'Claude' : 'Codex'
}

/** The modifier keys of a DOM event, as the relay's bit mask. */
export function modifiersOf(event: {
	readonly altKey: boolean
	readonly ctrlKey: boolean
	readonly metaKey: boolean
	readonly shiftKey: boolean
}): number {
	return (
		(event.altKey ? BROWSER_MODIFIER.alt : 0) |
		(event.ctrlKey ? BROWSER_MODIFIER.ctrl : 0) |
		(event.metaKey ? BROWSER_MODIFIER.meta : 0) |
		(event.shiftKey ? BROWSER_MODIFIER.shift : 0)
	)
}

/**
 * A point on the pane's canvas as a point on the page, in the frame's CSS pixels. The canvas
 * letterboxes the frame (`object-fit: contain`), so a point in the bars is off the page: null.
 * With `clamp`, such a point moves to the nearest page edge instead, for a drag that leaves the
 * page and must still end on it.
 */
export function toFramePoint(
	client: { readonly x: number; readonly y: number },
	box: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
	frame: { readonly width: number; readonly height: number },
	options?: { readonly clamp?: boolean },
): { readonly x: number; readonly y: number } | null {
	if (box.width <= 0 || box.height <= 0) return null
	const scale = Math.min(box.width / frame.width, box.height / frame.height)
	const left = box.left + (box.width - frame.width * scale) / 2
	const top = box.top + (box.height - frame.height * scale) / 2
	let x = (client.x - left) / scale
	let y = (client.y - top) / scale
	if (x < 0 || y < 0 || x > frame.width || y > frame.height) {
		if (!options?.clamp) return null
		x = Math.min(Math.max(x, 0), frame.width)
		y = Math.min(Math.max(y, 0), frame.height)
	}
	return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }
}

/** Input waiting while the previous batch is in flight; past this, the oldest is dropped. */
const MAX_QUEUED_INPUT = 512

export interface BrowserInputSender {
	push(event: BrowserInputEvent): void
}

/**
 * Sends the pane's input in order, one request at a time: what arrives while a request is in
 * flight goes in the next batch. Mouse moves in a row collapse to the last, and wheel turns in a
 * row add up, so a slow round trip sends fewer, larger batches rather than falling behind.
 */
export function createInputSender(send: (command: BrowserCommand) => Promise<unknown>): BrowserInputSender {
	let queued: BrowserInputEvent[] = []
	let inFlight = false
	const flush = async () => {
		if (inFlight || queued.length === 0) return
		inFlight = true
		const events = queued.splice(0, BROWSER_INPUT_BATCH_MAX)
		try {
			await send({ type: 'input', events })
		} catch {
			// Input lost on the way is not worth an error: the user sees the page did not react.
		} finally {
			inFlight = false
			void flush()
		}
	}
	return {
		push: (event) => {
			const last = queued.at(-1)
			if (
				event.type === 'mouse' &&
				event.action === 'move' &&
				last?.type === 'mouse' &&
				last.action === 'move' &&
				last.modifiers === event.modifiers
			) {
				queued[queued.length - 1] = event
			} else if (event.type === 'wheel' && last?.type === 'wheel' && last.modifiers === event.modifiers) {
				queued[queued.length - 1] = {
					...event,
					deltaX: last.deltaX + event.deltaX,
					deltaY: last.deltaY + event.deltaY,
				}
			} else {
				queued.push(event)
				if (queued.length > MAX_QUEUED_INPUT) queued = queued.slice(-MAX_QUEUED_INPUT)
			}
			void flush()
		},
	}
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
