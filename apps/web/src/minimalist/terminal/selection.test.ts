/**
 * Ported from coder/ghostty-web's lib/selection-manager.test.ts (MIT), rewritten for this module's
 * API and run against the real ghostty-vt.wasm 1.0.2, which owns the selection.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { type FrameRow, Ghostty, type GhosttyTerminal } from './ghostty'
import { type GridGeometry, locateCell } from './mouse'
import { attachSelection, ghosttySelectionTarget } from './selection'

let ghostty: Ghostty
beforeAll(async () => {
	ghostty = await Ghostty.load(readFileSync(join(import.meta.dirname, 'ghostty-vt.wasm')))
})

const COLS = 20
const ROWS = 5
const CELL = { cellWidth: 10, cellHeight: 20 }
const grid: GridGeometry = { ...CELL, cols: COLS, rows: ROWS }

let vt: GhosttyTerminal
let element: HTMLDivElement
let detach: () => void
let changed: ReturnType<typeof vi.fn>

const write = (text: string) => vt.write(new TextEncoder().encode(text))
/** Client coordinates of the middle of a cell; jsdom puts the element at 0,0. */
const at = (col: number, row: number) => ({ clientX: col * 10 + 5, clientY: row * 20 + 10 })

function mouse(type: 'mousedown' | 'mousemove' | 'mouseup', col: number, row: number, init: MouseEventInit = {}) {
	const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...at(col, row), ...init })
	;(type === 'mousedown' ? element : window).dispatchEvent(event)
}

function drag(from: [number, number], to: [number, number]) {
	mouse('mousedown', ...from, { detail: 1 })
	mouse('mousemove', ...to, { buttons: 1 })
	mouse('mouseup', ...to)
}

const selectedColumns = (row: FrameRow | undefined) =>
	(row?.cells ?? []).flatMap((cell, x) => (cell.selected ? [x] : []))

beforeEach(() => {
	vt = ghostty.createTerminal(COLS, ROWS)
	vt.resize(COLS, ROWS, CELL.cellWidth, CELL.cellHeight)
	element = document.createElement('div')
	document.body.append(element)
	changed = vi.fn()
	detach = attachSelection(
		element,
		ghosttySelectionTarget(vt, {
			locate: (x, y) => locateCell(element, x, y, grid),
			changed,
		}),
	)
})

afterEach(() => {
	detach()
	element.remove()
	vt.dispose()
})

describe('selection', () => {
	it('has no selection to begin with', () => {
		write('hello world')
		expect(vt.hasSelection()).toBe(false)
		expect(vt.selectionText()).toBe('')
	})

	it('selects the cells dragged over and copies their text', () => {
		write('hello world')
		drag([0, 0], [4, 0])
		expect(vt.hasSelection()).toBe(true)
		expect(vt.selectionText()).toBe('hello')
		expect(changed).toHaveBeenCalled()
	})

	it('selects backwards, right to left and bottom to top', () => {
		write('first line\r\nsecond line')
		drag([4, 0], [0, 0])
		expect(vt.selectionText()).toBe('first')
		drag([5, 1], [6, 0])
		expect(vt.selectionText()).toBe('line\nsecond')
	})

	it('extracts several lines', () => {
		write('one\r\ntwo\r\nthree')
		drag([0, 0], [4, 2])
		expect(vt.selectionText()).toBe('one\ntwo\nthree')
	})

	it('selects a word on double-click and a line on triple-click', () => {
		write('git status --short')
		mouse('mousedown', 6, 0, { detail: 2 })
		mouse('mouseup', 6, 0)
		expect(vt.selectionText()).toBe('status')
		mouse('mousedown', 6, 0, { detail: 3 })
		mouse('mouseup', 6, 0)
		expect(vt.selectionText()).toBe('git status --short')
	})

	it('clears the selection on a plain click', () => {
		write('hello world')
		drag([0, 0], [4, 0])
		mouse('mousedown', 2, 0, { detail: 1 })
		mouse('mouseup', 2, 0)
		expect(vt.hasSelection()).toBe(false)
	})

	it('highlights the selected cells in the frame', () => {
		write('hello world')
		vt.frame()
		drag([6, 0], [10, 0])
		const frame = vt.frame()
		expect(frame.dirty).not.toBe('clean')
		expect(selectedColumns(frame.changed.find((row) => row.y === 0))).toEqual([6, 7, 8, 9, 10])
		vt.clearSelection()
		expect(selectedColumns(vt.frame().changed.find((row) => row.y === 0))).toEqual([])
	})

	it('leaves the mouse to a program that tracks it, unless Shift is held', () => {
		write('hello world\x1b[?1000h')
		drag([0, 0], [4, 0])
		expect(vt.hasSelection()).toBe(false)
		mouse('mousedown', 0, 0, { detail: 1, shiftKey: true })
		mouse('mousemove', 4, 0, { buttons: 1, shiftKey: true })
		mouse('mouseup', 4, 0, { shiftKey: true })
		expect(vt.selectionText()).toBe('hello')
	})
})

describe('selection and scrollback', () => {
	beforeEach(() => {
		for (let line = 0; line < 12; line++) write(`line ${line}\r\n`)
		write('$ ')
	})

	it('copies text that has scrolled into scrollback', () => {
		vt.scrollViewport('top')
		drag([0, 0], [5, 1])
		expect(vt.selectionText()).toBe('line 0\nline 1')
	})

	it('copies a selection spanning scrollback and the screen', () => {
		vt.scrollViewport({ delta: -2 })
		drag([0, 0], [1, 4])
		const lines = vt.selectionText().split('\n')
		expect(lines[0]).toBe('line 6')
		expect(lines.at(-1)).toBe('li')
		expect(lines).toHaveLength(5)
	})

	it('keeps the selected text when the viewport scrolls', () => {
		drag([0, 0], [5, 0])
		const text = vt.selectionText()
		vt.scrollViewport('top')
		expect(vt.selectionText()).toBe(text)
		vt.scrollViewport('bottom')
		expect(vt.selectionText()).toBe(text)
	})

	it('scrolls into scrollback while a drag leaves the top of the grid', () => {
		const before = vt.scrollbar().offset
		mouse('mousedown', 3, 1, { detail: 1 })
		mouse('mousemove', 3, -1, { buttons: 1 })
		mouse('mouseup', 3, -1)
		expect(vt.scrollbar().offset).toBe(before - 1)
		// From column 3 of the row that scrolled in above row 0, down to the anchor at column 3 of row 1.
		expect(vt.selectionText().split('\n')).toEqual(['e 7', 'line 8', 'line'])
	})

	it('selects the right line on a triple-click in scrollback', () => {
		vt.scrollViewport('top')
		mouse('mousedown', 2, 3, { detail: 3 })
		mouse('mouseup', 2, 3)
		expect(vt.selectionText()).toBe('line 3')
	})
})
