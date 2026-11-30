import { ghosttyKey, type GhosttyTerminal, MODE, MOUSE_ACTION, MOUSE_BUTTON } from './ghostty'
import { keyMods } from './input-handler'

/**
 * Pointer and wheel input, ported in shape from coder/ghostty-web's mouse and scrolling handling
 * (MIT). While the program tracks the mouse, presses, releases, motion and the wheel become reports
 * from libghostty's mouse encoder; Shift hands the mouse back to selection. Otherwise the wheel
 * scrolls through scrollback, or sends arrow keys on the alternate screen (alternate scroll mode,
 * which is how `less` and `man` scroll).
 */

/** Where a pointer is on the grid. */
export interface CellLocation {
	/** The viewport cell, clamped to the grid. */
	readonly col: number
	readonly row: number
	/** Where in that cell, from 0 to 1. */
	readonly fx: number
	readonly fy: number
	/** -1 above the grid, 1 below it, 0 within it. */
	readonly outside: -1 | 0 | 1
}

export interface GridGeometry {
	readonly cellWidth: number
	readonly cellHeight: number
	readonly cols: number
	readonly rows: number
}

/** The cell under a client point, for a grid drawn at `element`'s top-left corner. */
export function locateCell(element: Element, clientX: number, clientY: number, grid: GridGeometry): CellLocation {
	const rect = element.getBoundingClientRect()
	const x = (clientX - rect.left) / grid.cellWidth
	const y = (clientY - rect.top) / grid.cellHeight
	const col = Math.min(grid.cols - 1, Math.max(0, Math.floor(x)))
	const row = Math.min(grid.rows - 1, Math.max(0, Math.floor(y)))
	const clamp = (value: number) => Math.min(1, Math.max(0, value))
	return {
		col,
		row,
		fx: clamp(x - col),
		fy: clamp(y - row),
		outside: y < 0 ? -1 : y >= grid.rows ? 1 : 0,
	}
}

export type WheelMode = 'report' | 'arrows' | 'scroll'

export interface MouseReport {
	/** One of MOUSE_ACTION. */
	readonly action: number
	/** One of MOUSE_BUTTON, or null for motion with no button held. */
	readonly button: number | null
	readonly mods: number
	readonly location: CellLocation
	readonly anyButtonPressed: boolean
}

export interface MouseTarget {
	locate(clientX: number, clientY: number): CellLocation
	/** Whether this event belongs to the program rather than to selection. */
	reportsMouse(event: MouseEvent | WheelEvent): boolean
	report(report: MouseReport): void
	wheelMode(): WheelMode
	/** Send `count` arrow presses, up or down. */
	arrows(up: boolean, count: number): void
	/** Scroll the viewport by `lines` (negative is up, into scrollback). */
	scroll(lines: number): void
	cellHeight(): number
	rows(): number
}

/** Arrow keys sent per wheel event on the alternate screen, so a flick doesn't flood the program. */
export const MAX_WHEEL_ARROWS = 5

function mouseButton(button: number): number | null {
	if (button === 0) return MOUSE_BUTTON.left
	if (button === 1) return MOUSE_BUTTON.middle
	if (button === 2) return MOUSE_BUTTON.right
	return null
}

/** The button a `buttons` bitmask holds first, for motion reports while dragging. */
function heldButton(buttons: number): number | null {
	if (buttons & 1) return MOUSE_BUTTON.left
	if (buttons & 4) return MOUSE_BUTTON.middle
	if (buttons & 2) return MOUSE_BUTTON.right
	return null
}

/** Wire pointer and wheel events on `element` to `target`; returns a function that removes them. */
export function attachMouse(element: HTMLElement, target: MouseTarget): () => void {
	let pressed = 0
	let wheelRemainder = 0

	const report = (event: MouseEvent, action: number, button: number | null) =>
		target.report({
			action,
			button,
			mods: keyMods(event),
			location: target.locate(event.clientX, event.clientY),
			anyButtonPressed: pressed > 0 || event.buttons !== 0,
		})

	const onWindowMove = (event: MouseEvent) => {
		if (pressed > 0) report(event, MOUSE_ACTION.motion, heldButton(event.buttons))
	}
	const onWindowUp = (event: MouseEvent) => {
		const button = mouseButton(event.button)
		pressed = Math.max(0, pressed - 1)
		if (pressed === 0) {
			window.removeEventListener('mousemove', onWindowMove)
			window.removeEventListener('mouseup', onWindowUp)
		}
		if (button !== null) report(event, MOUSE_ACTION.release, button)
	}
	const onDown = (event: MouseEvent) => {
		if (!target.reportsMouse(event)) return
		const button = mouseButton(event.button)
		if (button === null) return
		event.preventDefault()
		event.stopImmediatePropagation()
		if (pressed === 0) {
			window.addEventListener('mousemove', onWindowMove)
			window.addEventListener('mouseup', onWindowUp)
		}
		pressed++
		report(event, MOUSE_ACTION.press, button)
	}
	// Motion with no button held; any-event tracking (mode 1003) reports it, the encoder drops it
	// for the other modes.
	const onMove = (event: MouseEvent) => {
		if (pressed === 0 && target.reportsMouse(event)) report(event, MOUSE_ACTION.motion, null)
	}
	const onContextMenu = (event: MouseEvent) => {
		if (target.reportsMouse(event)) event.preventDefault()
	}
	const onWheel = (event: WheelEvent) => {
		const lineHeight = Math.max(1, target.cellHeight())
		let lines: number
		if (event.deltaMode === 1) lines = event.deltaY
		else if (event.deltaMode === 2) lines = event.deltaY * target.rows()
		else lines = event.deltaY / lineHeight
		if (!lines) return
		event.preventDefault()
		lines += wheelRemainder
		const whole = Math.trunc(lines)
		wheelRemainder = lines - whole
		if (!whole) return
		const mode = target.reportsMouse(event) ? 'report' : target.wheelMode()
		if (mode === 'report') {
			const button = whole < 0 ? MOUSE_BUTTON.wheelUp : MOUSE_BUTTON.wheelDown
			for (let index = 0; index < Math.abs(whole); index++) report(event, MOUSE_ACTION.press, button)
		} else if (mode === 'arrows') target.arrows(whole < 0, Math.min(MAX_WHEEL_ARROWS, Math.abs(whole)))
		else target.scroll(whole)
	}

	element.addEventListener('mousedown', onDown)
	element.addEventListener('mousemove', onMove)
	element.addEventListener('contextmenu', onContextMenu)
	element.addEventListener('wheel', onWheel, { passive: false })
	return () => {
		element.removeEventListener('mousedown', onDown)
		element.removeEventListener('mousemove', onMove)
		element.removeEventListener('contextmenu', onContextMenu)
		element.removeEventListener('wheel', onWheel)
		window.removeEventListener('mousemove', onWindowMove)
		window.removeEventListener('mouseup', onWindowUp)
	}
}

export interface GhosttyMouseOptions {
	readonly geometry: () => GridGeometry
	readonly locate: (clientX: number, clientY: number) => CellLocation
	readonly send: (bytes: Uint8Array) => void
	/** The viewport moved; repaint. */
	readonly scrolled?: () => void
}

/** A {@link MouseTarget} backed by a libghostty terminal. */
export function ghosttyMouseTarget(vt: GhosttyTerminal, options: GhosttyMouseOptions): MouseTarget {
	return {
		locate: options.locate,
		reportsMouse: (event) => vt.mouseTracking && !event.shiftKey,
		report({ action, button, mods, location, anyButtonPressed }) {
			const { cellWidth, cellHeight } = options.geometry()
			// Whole-pixel cells for the encoder; the position keeps the pointer in the cell it is in.
			const width = Math.max(1, Math.round(cellWidth))
			const height = Math.max(1, Math.round(cellHeight))
			const bytes = vt.encodeMouse(
				{
					action,
					button,
					mods,
					anyButtonPressed,
					x: (location.col + Math.min(location.fx, 0.999)) * width,
					y: (location.row + Math.min(location.fy, 0.999)) * height,
				},
				{ cellWidth: width, cellHeight: height },
			)
			if (bytes.length > 0) options.send(bytes)
		},
		wheelMode: () => (vt.activeScreen === 'alternate' && vt.mode(MODE.alternateScroll) ? 'arrows' : 'scroll'),
		arrows(up, count) {
			const key = ghosttyKey(up ? 'ArrowUp' : 'ArrowDown')
			for (let index = 0; index < count; index++) {
				const bytes = vt.encodeKey({ key, mods: 0, text: '' })
				if (bytes.length > 0) options.send(bytes)
			}
		},
		scroll(lines) {
			vt.scrollViewport({ delta: lines })
			options.scrolled?.()
		},
		cellHeight: () => options.geometry().cellHeight,
		rows: () => options.geometry().rows,
	}
}
