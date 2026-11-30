import type { BrowserCommand, BrowserDiagnostics } from '@devflow/api-contract/lib/browser'
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'

import {
	agentName,
	type BrowserDriver,
	type BrowserFrame,
	type BrowserInputEvent,
	createInputSender,
	modifiersOf,
	toFramePoint,
	useTaskBrowserFrames,
} from '@/minimalist/lib/browser'
import { plural } from '@/minimalist/lib/format'

type Send = (command: BrowserCommand, options?: { readonly silent?: boolean }) => Promise<boolean>

const MOUSE_BUTTONS = ['left', 'middle', 'right'] as const
const LINE_HEIGHT_PX = 16

/** Keys the pane leaves to the user's own browser: paste arrives as text through the paste event. */
const isPasteShortcut = (event: ReactKeyboardEvent) =>
	(event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'v'

/**
 * The live page: frames drawn on a canvas as they arrive, and, while the pane has focus, the user's
 * clicks, scrolling and typing sent to the page in the frame's coordinates.
 *
 * While an agent drives, a tinted shader covers the page and the input stops; Take control hands
 * the page to the user. While the user has control, a badge offers to hand it back.
 */
export function BrowserViewport({
	taskId,
	title,
	driver,
	diagnostics,
	send,
}: {
	taskId: string
	title?: string
	driver: BrowserDriver
	/** The page's console errors and failed requests, for the footer. */
	diagnostics?: BrowserDiagnostics
	send: Send
}) {
	const canvas = useRef<HTMLCanvasElement>(null)
	const surface = useRef<HTMLDivElement>(null)
	const drawn = useRef(0)
	const frameSize = useRef<{ width: number; height: number } | null>(null)
	const [size, setSize] = useState<{ width: number; height: number } | null>(null)
	const blocked = driver.kind === 'agent'
	const blockedRef = useRef(blocked)
	blockedRef.current = blocked
	const sender = useMemo(() => createInputSender((command) => send(command, { silent: true })), [send])
	/** Keys pressed on the page, released if the pane loses focus before their key-up. */
	const pressedKeys = useRef(new Set<string>())
	const dragging = useRef(false)

	useTaskBrowserFrames(taskId, (frame) => {
		const token = ++drawn.current
		void decodeFrame(frame).then((bitmap) => {
			const target = canvas.current
			if (bitmap === null) return
			if (token !== drawn.current || target === null) {
				bitmap.close?.()
				return
			}
			if (target.width !== frame.width) target.width = frame.width
			if (target.height !== frame.height) target.height = frame.height
			target.getContext('2d')?.drawImage(bitmap, 0, 0, frame.width, frame.height)
			bitmap.close?.()
			frameSize.current = { width: frame.width, height: frame.height }
			setSize((current) =>
				current?.width === frame.width && current.height === frame.height
					? current
					: { width: frame.width, height: frame.height },
			)
		})
	})

	/** With `clamp` (a drag), a point off the page lands on its nearest edge rather than nowhere. */
	const pointOf = (clientX: number, clientY: number, clamp = false) => {
		const target = canvas.current
		const frame = frameSize.current
		if (target === null || frame === null) return null
		return toFramePoint({ x: clientX, y: clientY }, target.getBoundingClientRect(), frame, { clamp })
	}

	const push = (event: BrowserInputEvent) => {
		if (!blockedRef.current) sender.push(event)
	}

	const mouse = (
		action: 'move' | 'down' | 'up',
		event: Pick<
			MouseEvent,
			'clientX' | 'clientY' | 'button' | 'detail' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'
		>,
	) => {
		const point = pointOf(event.clientX, event.clientY, dragging.current)
		if (point === null) return false
		const modifiers = modifiersOf(event)
		if (action === 'move') {
			push({ type: 'mouse', action, x: point.x, y: point.y, modifiers })
			return true
		}
		const button = MOUSE_BUTTONS[event.button] ?? 'left'
		const clickCount = Math.min(3, Math.max(1, event.detail))
		push({ type: 'mouse', action, x: point.x, y: point.y, button, clickCount, modifiers })
		return true
	}

	// A drag that leaves the canvas still reaches the page, and so does its release.
	useEffect(() => {
		const move = (event: MouseEvent) => {
			if (dragging.current) mouse('move', event)
		}
		const up = (event: MouseEvent) => {
			if (!dragging.current) return
			mouse('up', event)
			dragging.current = false
		}
		window.addEventListener('mousemove', move)
		window.addEventListener('mouseup', up)
		return () => {
			window.removeEventListener('mousemove', move)
			window.removeEventListener('mouseup', up)
		}
	})

	// React's wheel listener is passive, and the pane must keep the wheel from scrolling the app.
	useEffect(() => {
		const element = surface.current
		if (element === null) return
		const wheel = (event: WheelEvent) => {
			if (blockedRef.current) return
			const point = pointOf(event.clientX, event.clientY)
			if (point === null) return
			event.preventDefault()
			const unit =
				event.deltaMode === WheelEvent.DOM_DELTA_LINE
					? LINE_HEIGHT_PX
					: event.deltaMode === WheelEvent.DOM_DELTA_PAGE
						? (frameSize.current?.height ?? 800)
						: 1
			push({
				type: 'wheel',
				...point,
				deltaX: event.deltaX * unit,
				deltaY: event.deltaY * unit,
				modifiers: modifiersOf(event),
			})
		}
		element.addEventListener('wheel', wheel, { passive: false })
		return () => element.removeEventListener('wheel', wheel)
	})

	const onMouseDown = (event: ReactMouseEvent) => {
		if (blocked) return
		surface.current?.focus()
		if (mouse('down', event.nativeEvent)) {
			event.preventDefault()
			dragging.current = true
		}
	}

	const key = (action: 'down' | 'up', event: ReactKeyboardEvent) => {
		if (blocked || event.nativeEvent.isComposing || isPasteShortcut(event)) return
		event.preventDefault()
		if (action === 'down') pressedKeys.current.add(event.key)
		else pressedKeys.current.delete(event.key)
		push({ type: 'key', action, key: event.key, modifiers: modifiersOf(event) })
	}

	const releaseKeys = () => {
		for (const pressed of pressedKeys.current) push({ type: 'key', action: 'up', key: pressed, modifiers: 0 })
		pressedKeys.current.clear()
	}

	return (
		<>
			<div className="browser-viewport">
				<div
					ref={surface}
					className="browser-surface"
					// The page takes the keyboard while it has focus, like a page in a browser tab.
					tabIndex={0}
					aria-label={blocked ? 'Task browser page, in use by the agent' : 'Task browser page'}
					onMouseDown={onMouseDown}
					onMouseMove={(event) => {
						if (!dragging.current && !blocked) mouse('move', event.nativeEvent)
					}}
					onKeyDown={(event) => key('down', event)}
					onKeyUp={(event) => key('up', event)}
					onBlur={releaseKeys}
					onPaste={(event) => {
						if (blocked) return
						const text = event.clipboardData.getData('text/plain')
						event.preventDefault()
						if (text) push({ type: 'text', text: text.slice(0, 16_384) })
					}}
					onContextMenu={(event) => event.preventDefault()}
				>
					<canvas
						ref={canvas}
						className="browser-canvas"
						role="img"
						aria-label={title ? `Live view of ${title}` : 'Live view of the task browser'}
					/>
				</div>
				{driver.kind === 'agent' ? (
					<AgentShader
						agent={driver.agent}
						onTakeControl={() => {
							void send({ type: 'take-control' }).catch(() => undefined)
							surface.current?.focus()
						}}
					/>
				) : null}
				{driver.kind === 'user' ? (
					<ControlBadge onDone={() => void send({ type: 'release-control' }).catch(() => undefined)} />
				) : null}
			</div>
			<div className="browser-foot mono">
				{size ? <span>{`${size.width}×${size.height}`}</span> : null}
				<PageTrouble diagnostics={diagnostics} />
			</div>
		</>
	)
}

/**
 * The page's console errors and failed requests since it loaded, in the warning color when there
 * are any. The agent reads the messages themselves with its console and network tools.
 */
function PageTrouble({ diagnostics }: { diagnostics?: BrowserDiagnostics }) {
	const consoleErrors = diagnostics?.consoleErrors ?? 0
	const failedRequests = diagnostics?.failedRequests ?? 0
	return (
		<>
			<span
				className={consoleErrors > 0 ? 'err' : undefined}
				title="Errors in the page's console since it loaded; ask the agent to read them"
			>
				{plural(consoleErrors, 'console error')}
			</span>
			<span
				className={failedRequests > 0 ? 'err' : undefined}
				title="Requests that failed or got an HTTP error since the page loaded"
			>
				{plural(failedRequests, 'failed request')}
			</span>
		</>
	)
}

/** Tints and covers the page while the agent drives, so the user's clicks cannot reach it. */
function AgentShader({ agent, onTakeControl }: { agent: 'claude' | 'codex'; onTakeControl: () => void }) {
	return (
		<div className="browser-shader" aria-live="polite">
			<span className="browser-chip">
				<span className="browser-chip-dot" aria-hidden="true" />
				{`${agentName(agent)} is using the browser`}
				<button type="button" onClick={onTakeControl}>
					Take control
				</button>
			</span>
		</div>
	)
}

/** While the user has control: agent calls wait until Done, or until the user goes quiet. */
function ControlBadge({ onDone }: { onDone: () => void }) {
	return (
		<div className="browser-control" aria-live="polite">
			<span className="browser-chip">
				You're in control; the agent waits
				<button type="button" onClick={onDone}>
					Done
				</button>
			</span>
		</div>
	)
}

async function decodeFrame(frame: BrowserFrame): Promise<ImageBitmap | null> {
	try {
		const binary = atob(frame.jpegBase64)
		const bytes = new Uint8Array(binary.length)
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
		return await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
	} catch {
		return null
	}
}
