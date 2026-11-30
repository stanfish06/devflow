/**
 * Ported from coder/ghostty-web's lib/addons/fit.test.ts (MIT), rewritten for this module's API.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fitCells, observeFit, type TerminalSize } from './fit'

const cell = { width: 8, height: 17, baseline: 13 }

describe('fitCells', () => {
	it('counts the whole cells that fit', () => {
		expect(fitCells(800, 340, cell)).toEqual({ cols: 100, rows: 20 })
		expect(fitCells(803, 350, cell)).toEqual({ cols: 100, rows: 20 })
	})

	it('keeps at least two columns and one row', () => {
		expect(fitCells(3, 3, cell)).toEqual({ cols: 2, rows: 1 })
	})

	it('proposes nothing for a box with no area, such as a hidden pane', () => {
		expect(fitCells(0, 300, cell)).toBeNull()
		expect(fitCells(300, 0, cell)).toBeNull()
		expect(fitCells(300, 300, { ...cell, width: 0 })).toBeNull()
	})
})

describe('observeFit', () => {
	let observers: Array<{ callback: () => void; disconnect: ReturnType<typeof vi.fn> }>
	let element: HTMLDivElement
	let box: { width: number; height: number }

	beforeEach(() => {
		observers = []
		vi.stubGlobal(
			'ResizeObserver',
			class {
				readonly disconnect = vi.fn()
				constructor(readonly callback: () => void) {
					observers.push(this)
				}
				observe() {}
			},
		)
		box = { width: 816, height: 357 }
		element = document.createElement('div')
		element.style.padding = '2px 14px 6px'
		Object.defineProperty(element, 'clientWidth', { get: () => box.width })
		Object.defineProperty(element, 'clientHeight', { get: () => box.height })
		document.body.append(element)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
		element.remove()
	})

	it('fits the content box, inside the padding, straight away', () => {
		const sizes: TerminalSize[] = []
		observeFit(
			element,
			() => cell,
			(size) => sizes.push(size),
		)
		// 816 - 28 = 788 → 98 columns; 357 - 8 = 349 → 20 rows.
		expect(sizes).toEqual([{ cols: 98, rows: 20 }])
	})

	it('refits when the element resizes, and only when the size in cells changes', () => {
		const sizes: TerminalSize[] = []
		observeFit(
			element,
			() => cell,
			(size) => sizes.push(size),
		)
		box.width = 818
		observers[0]?.callback()
		box.height = 400
		observers[0]?.callback()
		expect(sizes).toEqual([
			{ cols: 98, rows: 20 },
			{ cols: 98, rows: 23 },
		])
	})

	it('keeps the last size while the pane is hidden', () => {
		const sizes: TerminalSize[] = []
		const fit = observeFit(
			element,
			() => cell,
			(size) => sizes.push(size),
		)
		box.width = 0
		box.height = 0
		fit.refit()
		expect(sizes).toHaveLength(1)
	})

	it('refits with new cell metrics once the web font has loaded', () => {
		const sizes: TerminalSize[] = []
		let metrics = cell
		const fit = observeFit(
			element,
			() => metrics,
			(size) => sizes.push(size),
		)
		metrics = { width: 7.5, height: 17.5, baseline: 13 }
		fit.refit()
		expect(sizes.at(-1)).toEqual({ cols: 105, rows: 19 })
	})

	it('stops observing once disconnected', () => {
		const fit = observeFit(
			element,
			() => cell,
			() => {},
		)
		fit.disconnect()
		expect(observers[0]?.disconnect).toHaveBeenCalledOnce()
	})
})
