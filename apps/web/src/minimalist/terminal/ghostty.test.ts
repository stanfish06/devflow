import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

import { type FrameRow, Ghostty, GHOSTTY_VT_WASM_SHA256, ghosttyKey, MODS, STYLE, UNDERLINE, WIDE } from './ghostty'
import { keyInput } from './input-handler'
import { Terminal } from './terminal'

const wasm = readFileSync(join(import.meta.dirname, 'ghostty-vt.wasm'))
const bytes = (text: string) => new TextEncoder().encode(text)
const rowText = (row: FrameRow | undefined) => row?.cells.map((cell) => cell.text).join('')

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
		expect(rowText(frame.changed[0])).toBe('hi')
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
		expect(frame.cursor).toMatchObject({ x: 4, y: 1, style: 'block' })
		terminal.dispose()
	})

	it('keeps wide characters and combining marks in one cell each', () => {
		const terminal = ghostty.createTerminal(10, 2)
		terminal.write(bytes('日本 é'))
		const [row] = terminal.frame().changed
		expect(row?.cells.slice(0, 6).map((cell) => cell.text)).toEqual(['日', '', '本', '', ' ', 'é'])
		expect(row?.cells.slice(0, 4).map((cell) => cell.wide)).toEqual([
			WIDE.wide,
			WIDE.spacerTail,
			WIDE.wide,
			WIDE.spacerTail,
		])
		terminal.dispose()
	})

	it('resizes and repaints in full', () => {
		const terminal = ghostty.createTerminal(20, 4)
		terminal.write(bytes('hello'))
		terminal.frame()
		terminal.resize(8, 3, 8, 17)
		const frame = terminal.frame()
		expect(frame).toMatchObject({ cols: 8, rows: 3, dirty: 'full' })
		expect(rowText(frame.changed[0])).toBe('hello')
		terminal.dispose()
	})

	it('hides the cursor when the program asks', () => {
		const terminal = ghostty.createTerminal(10, 2)
		terminal.write(bytes('\u001b[?25l'))
		expect(terminal.frame().cursor).toBeNull()
		terminal.dispose()
	})

	it('reads colours and styles, resolving the palette it was given', () => {
		const terminal = ghostty.createTerminal(20, 2)
		const palette = Array.from({ length: 256 }, (_, index) => index)
		palette[1] = 0xc4262e
		terminal.setColors({ foreground: 0x171717, background: 0xffffff, cursor: null, palette })
		terminal.write(bytes('\u001b[1;31mA\u001b[0m\u001b[3;4:3;48;2;1;2;3mB\u001b[0m\u001b[7;9mC\u001b[0mD'))
		const frame = terminal.frame()
		expect(frame.colors).toMatchObject({ foreground: 0x171717, background: 0xffffff })
		const [a, b, c, d] = frame.changed[0]?.cells ?? []
		expect(a).toMatchObject({ text: 'A', fg: 0xc4262e, bg: null })
		expect((a?.flags ?? 0) & STYLE.bold).toBeTruthy()
		expect(b).toMatchObject({ text: 'B', fg: null, bg: 0x010203 })
		expect((b?.flags ?? 0) & STYLE.italic).toBeTruthy()
		expect(((b?.flags ?? 0) & STYLE.underlineMask) >> STYLE.underlineShift).toBe(UNDERLINE.curly)
		expect((c?.flags ?? 0) & (STYLE.inverse | STYLE.strikethrough)).toBe(STYLE.inverse | STYLE.strikethrough)
		expect(d).toMatchObject({ text: 'D', fg: null, bg: null, flags: 0 })
		terminal.dispose()
	})

	it('reports the cursor shape the program picks', () => {
		const terminal = ghostty.createTerminal(10, 2)
		terminal.write(bytes('\u001b[6 q'))
		expect(terminal.frame().cursor).toMatchObject({ style: 'bar', blinking: false })
		terminal.write(bytes('\u001b[3 q'))
		expect(terminal.frame().cursor).toMatchObject({ style: 'underline', blinking: true })
		terminal.dispose()
	})

	it('switches to the alternate screen and back with the earlier output intact', () => {
		const terminal = ghostty.createTerminal(20, 3)
		terminal.write(bytes('$ before\r\n'))
		terminal.write(bytes('\u001b[?1049h'))
		expect(terminal.activeScreen).toBe('alternate')
		terminal.write(bytes('\u001b[Hfull screen'))
		expect(terminal.text()).toBe('full screen\n\n')
		terminal.write(bytes('\u001b[?1049l'))
		expect(terminal.activeScreen).toBe('primary')
		expect(terminal.text()).toBe('$ before\n\n')
		terminal.dispose()
	})

	it('answers device status and attribute queries through onPtyWrite', () => {
		const terminal = ghostty.createTerminal(20, 4)
		const replies: string[] = []
		terminal.onPtyWrite = (reply) => replies.push(new TextDecoder().decode(reply))
		terminal.write(bytes('abc\u001b[6n\u001b[c'))
		expect(replies).toEqual(['\u001b[1;4R', '\u001b[?62;22c'])
		terminal.dispose()
	})

	it('frames pastes for the paste mode', () => {
		const terminal = ghostty.createTerminal(10, 2)
		const decode = (text: string) => new TextDecoder().decode(terminal.encodePaste(text))
		expect(decode('a\nb\r\nc')).toBe('a\rb\rc')
		terminal.write(bytes('\u001b[?2004h'))
		expect(decode('a\nb')).toBe('\u001b[200~a\nb\u001b[201~')
		// A paste can't end the bracket early and run what follows.
		expect(decode('x\u001b[201~rm')).toBe('\u001b[200~x [201~rm\u001b[201~')
		terminal.dispose()
	})

	it('reports focus only while the program asks for it', () => {
		const terminal = ghostty.createTerminal(10, 2)
		expect([...terminal.encodeFocus(true)]).toEqual([])
		terminal.write(bytes('\u001b[?1004h'))
		expect(new TextDecoder().decode(terminal.encodeFocus(true))).toBe('\u001b[I')
		expect(new TextDecoder().decode(terminal.encodeFocus(false))).toBe('\u001b[O')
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

	it('leaves ⌃` to the app', () => {
		expect(keyInput(event({ code: 'Backquote', key: '`', ctrlKey: true }))).toBeNull()
		expect(keyInput(event({ code: 'Backquote', key: '`' }))).toMatchObject({ text: '`' })
	})
})

describe('Terminal', () => {
	it('sends the reply to a cursor-position query through onData, like a keystroke', async () => {
		const terminal = await Terminal.create(ghostty)
		const sent: string[] = []
		terminal.onData((data) => sent.push(new TextDecoder().decode(data)))
		terminal.write(bytes('$ \u001b[6n'))
		expect(sent).toEqual(['\u001b[1;3R'])
		terminal.dispose()
	})

	it('resets to a blank screen with no scrollback and default modes', async () => {
		const terminal = await Terminal.create(ghostty)
		terminal.write(bytes(`${'line\r\n'.repeat(60)}\u001b[?1049h\u001b[?2004halt`))
		terminal.reset()
		expect(terminal.text().trim()).toBe('')
		const sent: string[] = []
		terminal.onData((data) => sent.push(new TextDecoder().decode(data)))
		terminal.write(bytes('replayed\u001b[6n'))
		expect(terminal.text().split('\n')[0]).toBe('replayed')
		expect(sent).toEqual(['\u001b[1;9R'])
		terminal.dispose()
	})

	it('keeps replies apart for two terminals on one module', async () => {
		const first = await Terminal.create(ghostty)
		const second = await Terminal.create(ghostty)
		const replies = { first: [] as string[], second: [] as string[] }
		first.onData((data) => replies.first.push(new TextDecoder().decode(data)))
		second.onData((data) => replies.second.push(new TextDecoder().decode(data)))
		second.write(bytes('\r\n\u001b[6n'))
		expect(replies).toEqual({ first: [], second: ['\u001b[2;1R'] })
		first.dispose()
		second.dispose()
	})
})
