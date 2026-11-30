import type { GhosttyTerminal, ScreenPoint } from './ghostty'
import type { CellLocation } from './mouse'

/**
 * Mouse selection, ported in shape from coder/ghostty-web's lib/selection-manager.ts (MIT): drag to
 * select cells, double-click for a word, triple-click for a line. The selection itself lives in
 * libghostty, which tracks it as the screen scrolls, highlights it in the render state and formats
 * it for copying; this module only turns pointer gestures into it.
 */
export interface SelectionTarget {
	locate(clientX: number, clientY: number): CellLocation
	/** Whether the program owns this press (mouse tracking without Shift). */
	reportsMouse(event: MouseEvent): boolean
	viewportToScreen(col: number, row: number): ScreenPoint
	selectRange(anchor: ScreenPoint, head: ScreenPoint): boolean
	selectWord(point: ScreenPoint): boolean
	selectLine(point: ScreenPoint): boolean
	clearSelection(): void
	/** Scroll the viewport by `lines` while a drag leaves the grid. */
	scroll(lines: number): void
	/** The selection changed; repaint. */
	changed(): void
}

type Gesture = 'cell' | 'word' | 'line'

/** Wire selection gestures on `element` to `target`; returns a function that removes them. */
export function attachSelection(element: HTMLElement, target: SelectionTarget): () => void {
	let anchor: ScreenPoint | null = null
	let gesture: Gesture = 'cell'
	let dragged = false

	const pointAt = (event: MouseEvent) => {
		const location = target.locate(event.clientX, event.clientY)
		return { location, point: target.viewportToScreen(location.col, location.row) }
	}
	const onMove = (event: MouseEvent) => {
		if (!anchor || gesture !== 'cell') return
		const { location } = pointAt(event)
		// Dragging past the top or bottom edge pulls scrollback into view.
		if (location.outside !== 0) target.scroll(location.outside)
		const head = target.viewportToScreen(location.col, location.row)
		if (!dragged && head.x === anchor.x && head.y === anchor.y) return
		dragged = true
		target.selectRange(anchor, head)
		target.changed()
	}
	const onUp = () => {
		anchor = null
		window.removeEventListener('mousemove', onMove)
		window.removeEventListener('mouseup', onUp)
	}
	const onDown = (event: MouseEvent) => {
		if (event.button !== 0 || target.reportsMouse(event)) return
		const { point } = pointAt(event)
		const clicks = Math.max(1, event.detail || 1)
		dragged = false
		if (clicks >= 3) {
			gesture = 'line'
			if (!target.selectLine(point)) target.clearSelection()
		} else if (clicks === 2) {
			gesture = 'word'
			if (!target.selectWord(point)) target.clearSelection()
		} else {
			gesture = 'cell'
			target.clearSelection()
		}
		target.changed()
		anchor = point
		window.addEventListener('mousemove', onMove)
		window.addEventListener('mouseup', onUp)
	}

	element.addEventListener('mousedown', onDown)
	return () => {
		element.removeEventListener('mousedown', onDown)
		onUp()
	}
}

export interface GhosttySelectionOptions {
	readonly locate: (clientX: number, clientY: number) => CellLocation
	readonly changed: () => void
}

/** A {@link SelectionTarget} backed by a libghostty terminal. */
export function ghosttySelectionTarget(vt: GhosttyTerminal, options: GhosttySelectionOptions): SelectionTarget {
	return {
		locate: options.locate,
		reportsMouse: (event) => vt.mouseTracking && !event.shiftKey,
		viewportToScreen: (col, row) => vt.viewportToScreen(col, row),
		selectRange: (anchor, head) => vt.selectRange(anchor, head),
		selectWord: (point) => vt.selectWord(point),
		selectLine: (point) => vt.selectLine(point),
		clearSelection: () => vt.clearSelection(),
		scroll: (lines) => vt.scrollViewport({ delta: lines }),
		changed: options.changed,
	}
}
