import type { CellMetrics } from './renderer'

export interface TerminalSize {
	readonly cols: number
	readonly rows: number
}

/** How many whole cells fit in a box; null when the box has no area (it is hidden). */
export function fitCells(width: number, height: number, cell: CellMetrics): TerminalSize | null {
	if (width <= 0 || height <= 0 || cell.width <= 0 || cell.height <= 0) return null
	return {
		cols: Math.max(2, Math.floor(width / cell.width)),
		rows: Math.max(1, Math.floor(height / cell.height)),
	}
}

/**
 * Call `onFit` with the cols and rows that fit `element`'s content box, now and whenever it resizes.
 * A hidden element keeps its last size instead of shrinking to nothing.
 */
export function observeFit(
	element: HTMLElement,
	cell: () => CellMetrics,
	onFit: (size: TerminalSize) => void,
): { refit(): void; disconnect(): void } {
	let last: TerminalSize | null = null
	const refit = () => {
		const style = getComputedStyle(element)
		const width = element.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0')
		const height =
			element.clientHeight - parseFloat(style.paddingTop || '0') - parseFloat(style.paddingBottom || '0')
		const size = fitCells(width, height, cell())
		if (!size || (size.cols === last?.cols && size.rows === last.rows)) return
		last = size
		onFit(size)
	}
	const observer = new ResizeObserver(refit)
	observer.observe(element)
	refit()
	return { refit, disconnect: () => observer.disconnect() }
}
