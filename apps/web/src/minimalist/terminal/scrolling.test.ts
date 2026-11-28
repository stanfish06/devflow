/**
 * Ported from coder/ghostty-web's lib/scrolling.test.ts (MIT), rewritten for this module's API and
 * run against the real ghostty-vt.wasm 1.0.2. Also covers mouse reporting, which shares the wheel.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Ghostty, type GhosttyTerminal } from './ghostty'
import { attachMouse, ghosttyMouseTarget, type GridGeometry, locateCell, MAX_WHEEL_ARROWS } from './mouse'

let ghostty: Ghostty
beforeAll(async () => {
	ghostty = await Ghostty.load(readFileSync(join(import.meta.dirname, 'ghostty-vt.wasm')))
})

const COLS = 80
const ROWS = 24
const grid: GridGeometry = { cellWidth: 10, cellHeight: 20, cols: COLS, rows: ROWS }

let vt: GhosttyTerminal
let element: HTMLDivElement
let sent: string[]
let scrolled: ReturnType<typeof vi.fn>
let detach: () => void

const write = (text: string) => vt.write(new TextEncoder().encode(text))
const fill = (lines = 50) => {
	for (let line = 0; line < lines; line++) write(`Line ${line}\r\n`)
}
const offset = () => vt.scrollbar().offset
const bottom = () => vt.scrollbar().total - vt.scrollbar().len

function wheel(deltaY: number, init: WheelEventInit = {}) {
	const event = new WheelEvent('wheel', {
		deltaY,
		bubbles: true,
		cancelable: true,
		clientX: 35,
		clientY: 45,
		...init,
	})
	element.dispatchEvent(event)
	return event
}

beforeEach(() => {
	vt = ghostty.createTerminal(COLS, ROWS)
	vt.resize(COLS, ROWS, grid.cellWidth, grid.cellHeight)
	element = document.createElement('div')
	document.body.append(element)
	sent = []
	scrolled = vi.fn()
	detach = attachMouse(
		element,
		ghosttyMouseTarget(vt, {
			geometry: () => grid,
			locate: (x, y) => locateCell(element, x, y, grid),
			send: (bytes) => sent.push(new TextDecoder().decode(bytes)),
			scrolled,
		}),
	)
})

afterEach(() => {
	detach()
	element.remove()
	vt.dispose()
})

describe('normal screen', () => {
	it('scrolls the viewport into scrollback on wheel up', () => {
		fill()
		expect(offset()).toBe(bottom())
		const event = wheel(-100)
		expect(event.defaultPrevented).toBe(true)
		expect(offset()).toBe(bottom() - 5)
		expect(vt.viewportAtBottom).toBe(false)
		expect(scrolled).toHaveBeenCalled()
	})

	it('scrolls back down on wheel down, but not past the live screen', () => {
		fill()
		wheel(-200)
		wheel(100)
		expect(offset()).toBe(bottom() - 5)
		wheel(1000)
		expect(offset()).toBe(bottom())
		expect(vt.viewportAtBottom).toBe(true)
	})

	it('sends nothing to the program', () => {
		fill()
		wheel(-100)
		wheel(100)
		expect(sent).toEqual([])
	})
})

describe('alternate screen', () => {
	beforeEach(() => {
		fill()
		write('\x1b[?1049h')
	})

	it('is detected', () => {
		expect(vt.activeScreen).toBe('alternate')
	})

	it('sends arrow keys on the wheel instead of scrolling', () => {
		const before = offset()
		wheel(-60)
		wheel(40)
		expect(sent).toEqual(['\x1b[A', '\x1b[A', '\x1b[A', '\x1b[B', '\x1b[B'])
		expect(offset()).toBe(before)
	})

	it('follows application cursor mode', () => {
		write('\x1b[?1h')
		wheel(-20)
		expect(sent).toEqual(['\x1bOA'])
	})

	it(`caps the arrows at ${MAX_WHEEL_ARROWS} per wheel event`, () => {
		wheel(-1000)
		expect(sent).toHaveLength(MAX_WHEEL_ARROWS)
	})

	it('scrolls nothing when the program turns alternate scroll off', () => {
		write('\x1b[?1007l')
		wheel(-100)
		expect(sent).toEqual([])
	})
})

describe('mode transitions', () => {
	it('switches to arrows on entering the alternate screen and back to scrolling on leaving it', () => {
		fill()
		wheel(-40)
		expect(sent).toEqual([])
		const scrolledBack = offset()
		write('\x1b[?1049h')
		wheel(-40)
		expect(sent).toEqual(['\x1b[A', '\x1b[A'])
		write('\x1b[?1049l')
		sent.length = 0
		vt.scrollViewport('bottom')
		wheel(-40)
		expect(sent).toEqual([])
		expect(offset()).toBe(bottom() - 2)
		expect(scrolledBack).toBe(bottom() - 2)
	})
})

describe('mouse reporting', () => {
	const press = (init: MouseEventInit) =>
		element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...init }))
	const release = (init: MouseEventInit) =>
		window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, ...init }))
	const move = (target: EventTarget, init: MouseEventInit) =>
		target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, ...init }))

	it('reports the wheel as buttons 4 and 5 in SGR format', () => {
		write('\x1b[?1000h\x1b[?1006h')
		wheel(-40)
		wheel(20)
		// Column 4, row 3: the pointer sits at 35,45 with 10×20 cells.
		expect(sent).toEqual(['\x1b[<64;4;3M', '\x1b[<64;4;3M', '\x1b[<65;4;3M'])
	})

	it('reports presses and releases at the cell under the pointer', () => {
		write('\x1b[?1000h\x1b[?1006h')
		press({ button: 0, clientX: 95, clientY: 105 })
		release({ button: 0, clientX: 95, clientY: 105 })
		press({ button: 2, clientX: 5, clientY: 5 })
		release({ button: 2, clientX: 5, clientY: 5 })
		expect(sent).toEqual(['\x1b[<0;10;6M', '\x1b[<0;10;6m', '\x1b[<2;1;1M', '\x1b[<2;1;1m'])
	})

	it('reports drags in button-event mode and plain motion only in any-event mode', () => {
		write('\x1b[?1002h\x1b[?1006h')
		move(element, { clientX: 15, clientY: 5 })
		expect(sent).toEqual([])
		press({ button: 0, clientX: 5, clientY: 5 })
		move(window, { buttons: 1, clientX: 25, clientY: 5 })
		release({ button: 0, clientX: 25, clientY: 5 })
		expect(sent).toEqual(['\x1b[<0;1;1M', '\x1b[<32;3;1M', '\x1b[<0;3;1m'])
		sent.length = 0
		write('\x1b[?1003h')
		move(element, { clientX: 45, clientY: 5 })
		expect(sent).toEqual(['\x1b[<35;5;1M'])
	})

	it('reports modifiers', () => {
		write('\x1b[?1000h\x1b[?1006h')
		press({ button: 0, ctrlKey: true, clientX: 5, clientY: 5 })
		expect(sent).toEqual(['\x1b[<16;1;1M'])
	})

	it('hands the mouse back to selection while Shift is held', () => {
		write('\x1b[?1000h\x1b[?1006h')
		press({ button: 0, shiftKey: true, clientX: 5, clientY: 5 })
		release({ button: 0, shiftKey: true, clientX: 5, clientY: 5 })
		expect(sent).toEqual([])
	})

	it('keeps right-click for the program while it tracks the mouse', () => {
		write('\x1b[?1000h')
		const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
		element.dispatchEvent(menu)
		expect(menu.defaultPrevented).toBe(true)
	})

	it('reports nothing while the program does not track the mouse', () => {
		press({ button: 0, clientX: 5, clientY: 5 })
		release({ button: 0, clientX: 5, clientY: 5 })
		expect(sent).toEqual([])
	})
})

describe('edge cases', () => {
	it('ignores a zero delta', () => {
		fill()
		const event = wheel(0)
		expect(event.defaultPrevented).toBe(false)
		expect(offset()).toBe(bottom())
	})

	it('adds up small deltas, as trackpads send them', () => {
		fill()
		for (let step = 0; step < 4; step++) wheel(-5)
		expect(offset()).toBe(bottom() - 1)
	})

	it('reads line and page delta modes', () => {
		fill(100)
		wheel(-3, { deltaMode: 1 })
		expect(offset()).toBe(bottom() - 3)
		wheel(-1, { deltaMode: 2 })
		expect(offset()).toBe(bottom() - 3 - ROWS)
	})
})

describe('viewport scrolling', () => {
	beforeEach(() => fill(100))

	it('scrolls by lines both ways', () => {
		vt.scrollViewport({ delta: -10 })
		expect(offset()).toBe(bottom() - 10)
		vt.scrollViewport({ delta: 4 })
		expect(offset()).toBe(bottom() - 6)
	})

	it('stops at the top and the bottom', () => {
		vt.scrollViewport({ delta: -10_000 })
		expect(offset()).toBe(0)
		vt.scrollViewport({ delta: 10_000 })
		expect(offset()).toBe(bottom())
	})

	it('jumps to either end', () => {
		vt.scrollViewport('top')
		expect(offset()).toBe(0)
		expect(vt.text().split('\n')[0]).toBe('Line 0')
		vt.scrollViewport('bottom')
		expect(vt.viewportAtBottom).toBe(true)
	})

	it('repaints the viewport after a scroll', () => {
		vt.frame()
		vt.scrollViewport({ delta: -1 })
		expect(vt.frame().dirty).toBe('full')
	})
})
