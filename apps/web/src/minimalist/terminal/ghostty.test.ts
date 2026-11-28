import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

import { Ghostty, GHOSTTY_VT_WASM_SHA256, ghosttyKey, MODS } from './ghostty'
import { keyInput, pasteBytes } from './input-handler'

const wasm = readFileSync(join(import.meta.dirname, 'ghostty-vt.wasm'))
const bytes = (text: string) => new TextEncoder().encode(text)

let ghostty: Ghostty
beforeAll(async () => {
	ghostty = await Ghostty.load(wasm)
})

describe('ghostty-vt.wasm', () => {
	it('is the pinned official vt-1.0.2 small build', () => {
		expect(createHash('sha256').update(wasm).digest('hex')).toBe(GHOSTTY_VT_WASM_SHA256)
	})

	it('writes text and reads it back as rows', () => {
		const terminal = ghostty.createTerminal(20, 4)
		terminal.write(bytes('hi\r\n'))
		const frame = terminal.frame()
		expect(frame).toMatchObject({ cols: 20, rows: 4, dirty: 'full', cursor: { x: 0, y: 1 } })
		expect(frame.changed).toHaveLength(4)
		expect(frame.changed[0]?.cells.join('')).toBe('hi')
		expect(terminal.text()).toBe('hi\n\n\n')
		terminal.dispose()
	})

	it('reports only the rows that changed, then nothing', () => {
		const terminal = ghostty.createTerminal(20, 4)
		terminal.write(bytes('one\r\ntwo'))
		terminal.frame()
		expect(terminal.frame().dirty).toBe('clean')
		terminal.write(bytes('!'))
		const frame = terminal.frame()
		expect(frame.dirty).toBe('partial')
		expect(frame.changed.map((row) => row.y)).toEqual([1])
		expect(frame.cursor).toEqual({ x: 4, y: 1 })
		terminal.dispose()
	})

	it('keeps wide characters and combining marks in one cell each', () => {
		const terminal = ghostty.createTerminal(10, 2)
		terminal.write(bytes('日本 é'))
		const [row] = terminal.frame().changed
		expect(row?.cells.slice(0, 6)).toEqual(['日', '', '本', '', ' ', 'é'])
		terminal.dispose()
	})

	it('resizes and repaints in full', () => {
		const terminal = ghostty.createTerminal(20, 4)
		terminal.write(bytes('hello'))
		terminal.frame()
		terminal.resize(8, 3, 8, 17)
		const frame = terminal.frame()
		expect(frame).toMatchObject({ cols: 8, rows: 3, dirty: 'full' })
		expect(frame.changed[0]?.cells.join('')).toBe('hello')
		terminal.dispose()
	})

	it('hides the cursor when the program asks', () => {
		const terminal = ghostty.createTerminal(10, 2)
		terminal.write(bytes('\u001b[?25l'))
		expect(terminal.frame().cursor).toBeNull()
		terminal.dispose()
	})

	it('encodes keys under the terminal modes', () => {
		const terminal = ghostty.createTerminal(10, 2)
		const encode = (code: string, mods = 0, text = '', consumedMods = 0) => [
			...terminal.encodeKey({ key: ghosttyKey(code), mods, text, consumedMods }),
		]
		expect(encode('KeyA', 0, 'a')).toEqual([0x61])
		expect(encode('KeyA', MODS.shift, 'A', MODS.shift)).toEqual([0x41])
		expect(encode('KeyC', MODS.ctrl, 'c')).toEqual([0x03])
		expect(encode('Enter')).toEqual([0x0d])
		expect(encode('Backspace')).toEqual([0x7f])
		expect(encode('ArrowUp')).toEqual([0x1b, 0x5b, 0x41])
		expect(encode('ShiftLeft', MODS.shift)).toEqual([])
		// DECCKM: the shell switched to application cursor keys.
		terminal.write(bytes('\u001b[?1h'))
		expect(encode('ArrowUp')).toEqual([0x1b, 0x4f, 0x41])
		terminal.dispose()
	})
})

describe('keyboard events', () => {
	const event = (init: KeyboardEventInit & { code: string; key: string }) =>
		({
			isComposing: false,
			keyCode: 0,
			shiftKey: false,
			ctrlKey: false,
			altKey: false,
			metaKey: false,
			getModifierState: () => false,
			...init,
		}) as unknown as KeyboardEvent

	it('leaves ⌘-chords and composition to the browser and the app', () => {
		expect(keyInput(event({ code: 'KeyK', key: 'k', metaKey: true }))).toBeNull()
		expect(keyInput(event({ code: 'KeyA', key: 'a', isComposing: true }))).toBeNull()
		expect(keyInput(event({ code: 'Quote', key: 'Dead' }))).toBeNull()
	})

	it('maps printable and control keys', () => {
		expect(keyInput(event({ code: 'KeyB', key: 'B', shiftKey: true }))).toMatchObject({
			key: ghosttyKey('KeyB'),
			mods: MODS.shift,
			consumedMods: MODS.shift,
			text: 'B',
			unshiftedCodepoint: 'b'.codePointAt(0),
		})
		expect(keyInput(event({ code: 'KeyR', key: 'r', ctrlKey: true }))).toMatchObject({ mods: MODS.ctrl, text: 'r' })
		expect(keyInput(event({ code: 'Escape', key: 'Escape' }))).toMatchObject({
			key: ghosttyKey('Escape'),
			text: '',
		})
	})

	it('pastes line breaks as carriage returns', () => {
		expect(new TextDecoder().decode(pasteBytes('a\nb\r\nc'))).toBe('a\rb\rc')
	})
})
