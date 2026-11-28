/**
 * Ported from coder/ghostty-web's lib/input-handler.test.ts (MIT), rewritten for this module's API
 * and run against the real ghostty-vt.wasm 1.0.2: every key goes through libghostty's key encoder.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Ghostty, type GhosttyTerminal } from './ghostty'
import { attachInput, type InputTarget } from './input-handler'

let ghostty: Ghostty
beforeAll(async () => {
	ghostty = await Ghostty.load(readFileSync(join(import.meta.dirname, 'ghostty-vt.wasm')))
})

let vt: GhosttyTerminal
let textarea: HTMLTextAreaElement
let sent: string[]
let detach: () => void
let target: InputTarget

const decoder = new TextDecoder()
const write = (text: string) => vt.write(new TextEncoder().encode(text))

beforeEach(() => {
	vt = ghostty.createTerminal(80, 24)
	textarea = document.createElement('textarea')
	document.body.append(textarea)
	sent = []
	target = {
		encodeKey: (input) => vt.encodeKey(input),
		encodePaste: (text) => vt.encodePaste(text),
		send: (bytes) => sent.push(decoder.decode(bytes)),
		copySelection: vi.fn(() => true),
		selectionText: () => 'selected text',
		onComposition: vi.fn(),
	}
	detach = attachInput(textarea, target)
})

afterEach(() => {
	detach()
	textarea.remove()
	vt.dispose()
})

/** Dispatch a keydown; returns whether the terminal claimed it (preventDefault). */
function key(code: string, keyValue: string, init: KeyboardEventInit = {}): boolean {
	const event = new KeyboardEvent('keydown', { code, key: keyValue, bubbles: true, cancelable: true, ...init })
	textarea.dispatchEvent(event)
	return event.defaultPrevented
}

function clipboardEvent(type: 'paste' | 'copy', text: string | null) {
	const data = new Map<string, string>()
	if (text !== null) data.set('text/plain', text)
	const event = new Event(type, { bubbles: true, cancelable: true })
	Object.defineProperty(event, 'clipboardData', {
		value:
			text === null
				? null
				: {
						getData: (format: string) => data.get(format) ?? '',
						setData: (f: string, v: string) => data.set(f, v),
					},
	})
	return { event, data }
}

function compose(type: 'compositionstart' | 'compositionupdate' | 'compositionend', data: string) {
	textarea.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }))
}

describe('lifecycle', () => {
	it('stops listening once detached', () => {
		detach()
		key('KeyA', 'a')
		expect(sent).toEqual([])
		// Detaching twice is harmless.
		detach()
	})
})

describe('printable characters', () => {
	it('encodes lowercase and uppercase letters', () => {
		key('KeyA', 'a')
		key('KeyZ', 'z')
		key('KeyA', 'A', { shiftKey: true })
		expect(sent).toEqual(['a', 'z', 'A'])
	})

	it('encodes digits, punctuation and space', () => {
		key('Digit0', '0')
		key('Digit9', '9')
		key('Period', '.')
		key('Digit1', '!', { shiftKey: true })
		key('Slash', '/')
		key('Space', ' ')
		expect(sent).toEqual(['0', '9', '.', '!', '/', ' '])
	})

	it('claims every key it sends', () => {
		expect(key('KeyA', 'a')).toBe(true)
		expect(key('Enter', 'Enter')).toBe(true)
		expect(key('KeyB', 'b', { ctrlKey: true })).toBe(true)
	})
})

describe('IME composition', () => {
	it('sends only the committed text', () => {
		compose('compositionstart', '')
		compose('compositionupdate', 'n')
		key('KeyN', 'n', { isComposing: true })
		compose('compositionupdate', 'ni')
		compose('compositionend', '你好')
		expect(sent).toEqual(['你好'])
		expect(target.onComposition).toHaveBeenNthCalledWith(1, true)
		expect(target.onComposition).toHaveBeenNthCalledWith(2, false)
	})

	it('ignores keydowns during composition, including keyCode 229', () => {
		compose('compositionstart', '')
		expect(key('KeyA', 'a', { isComposing: true })).toBe(false)
		const event = new KeyboardEvent('keydown', { code: 'KeyB', key: 'b', cancelable: true })
		Object.defineProperty(event, 'keyCode', { value: 229 })
		textarea.dispatchEvent(event)
		expect(sent).toEqual([])
		compose('compositionend', 'a')
		expect(sent).toEqual(['a'])
	})

	it('commits once when an input event follows compositionend', () => {
		compose('compositionstart', '')
		compose('compositionend', '日本')
		textarea.value = '日本'
		textarea.dispatchEvent(new InputEvent('input', { data: '日本', inputType: 'insertText', bubbles: true }))
		expect(sent).toEqual(['日本'])
		expect(textarea.value).toBe('')
	})

	it('sends text that arrives without a keydown, like dictation', () => {
		textarea.value = 'hello'
		textarea.dispatchEvent(new InputEvent('input', { data: 'hello', inputType: 'insertText', bubbles: true }))
		expect(sent).toEqual(['hello'])
	})
})

describe('control characters', () => {
	it.each([
		['KeyA', 'a', '\x01'],
		['KeyC', 'c', '\x03'],
		['KeyD', 'd', '\x04'],
		['KeyZ', 'z', '\x1a'],
		['KeyR', 'r', '\x12'],
		['KeyB', 'b', '\x02'],
		['KeyK', 'k', '\x0b'],
		// Literal-next in readline: Ctrl-V goes to the shell rather than pasting.
		['KeyV', 'v', '\x16'],
	])('encodes Ctrl+%s', (code, value, expected) => {
		expect(key(code, value, { ctrlKey: true })).toBe(true)
		expect(sent).toEqual([expected])
	})

	it('leaves ⌘-chords to the app and the browser', () => {
		expect(key('KeyC', 'c', { metaKey: true })).toBe(false)
		expect(key('KeyV', 'v', { metaKey: true })).toBe(false)
		expect(key('KeyK', 'k', { metaKey: true })).toBe(false)
		expect(sent).toEqual([])
	})

	it('leaves ⌃` to the app, which moves focus to the composer', () => {
		expect(key('Backquote', '`', { ctrlKey: true })).toBe(false)
		expect(sent).toEqual([])
	})

	it('copies with ⌃⇧C and leaves ⌃⇧V to the browser’s paste', () => {
		expect(key('KeyC', 'C', { ctrlKey: true, shiftKey: true })).toBe(true)
		expect(target.copySelection).toHaveBeenCalledOnce()
		expect(key('KeyV', 'V', { ctrlKey: true, shiftKey: true })).toBe(false)
		expect(sent).toEqual([])
	})
})

describe('special keys', () => {
	it.each([
		['Enter', 'Enter', '\r'],
		['Tab', 'Tab', '\t'],
		['Escape', 'Escape', '\x1b'],
		['Backspace', 'Backspace', '\x7f'],
		['Home', 'Home', '\x1b[H'],
		['End', 'End', '\x1b[F'],
		['PageUp', 'PageUp', '\x1b[5~'],
		['PageDown', 'PageDown', '\x1b[6~'],
		['Delete', 'Delete', '\x1b[3~'],
		['Insert', 'Insert', '\x1b[2~'],
		['F1', 'F1', '\x1bOP'],
		['F12', 'F12', '\x1b[24~'],
	])('encodes %s', (code, value, expected) => {
		key(code, value)
		expect(sent).toEqual([expected])
	})

	it('sends CSI arrows normally and SS3 arrows in application cursor mode', () => {
		key('ArrowUp', 'ArrowUp')
		key('ArrowDown', 'ArrowDown')
		key('ArrowRight', 'ArrowRight')
		key('ArrowLeft', 'ArrowLeft')
		write('\x1b[?1h')
		key('ArrowUp', 'ArrowUp')
		key('ArrowLeft', 'ArrowLeft')
		expect(sent).toEqual(['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1bOA', '\x1bOD'])
	})

	it('ignores keys with no code and no text', () => {
		expect(key('', 'Unidentified')).toBe(false)
		expect(key('', 'Process')).toBe(false)
		expect(sent).toEqual([])
	})

	it('sends nothing for a bare modifier', () => {
		key('ShiftLeft', 'Shift', { shiftKey: true })
		key('ControlLeft', 'Control', { ctrlKey: true })
		expect(sent).toEqual([])
	})
})

describe('modifier combinations', () => {
	it('encodes Alt as an escape prefix and modified arrows as CSI 1;m', () => {
		key('KeyF', 'f', { altKey: true })
		key('ArrowLeft', 'ArrowLeft', { ctrlKey: true })
		key('ArrowRight', 'ArrowRight', { shiftKey: true })
		expect(sent).toEqual(['\x1bf', '\x1b[1;5D', '\x1b[1;2C'])
	})
})

describe('clipboard', () => {
	it('pastes text with line breaks as carriage returns', () => {
		const { event } = clipboardEvent('paste', 'Line 1\nLine 2\nLine 3')
		textarea.dispatchEvent(event)
		expect(event.defaultPrevented).toBe(true)
		expect(sent).toEqual(['Line 1\rLine 2\rLine 3'])
	})

	it('brackets the paste when the program enabled bracketed paste', () => {
		write('\x1b[?2004h')
		textarea.dispatchEvent(clipboardEvent('paste', 'if x:\n    y').event)
		expect(sent).toEqual(['\x1b[200~if x:\n    y\x1b[201~'])
	})

	it('pastes from beforeinput insertFromPaste', () => {
		textarea.dispatchEvent(
			new InputEvent('beforeinput', { inputType: 'insertFromPaste', data: 'from beforeinput', cancelable: true }),
		)
		expect(sent).toEqual(['from beforeinput'])
	})

	it('pastes once when both a paste event and beforeinput arrive, in either order', () => {
		textarea.dispatchEvent(clipboardEvent('paste', 'once').event)
		textarea.dispatchEvent(
			new InputEvent('beforeinput', { inputType: 'insertFromPaste', data: 'once', cancelable: true }),
		)
		expect(sent).toEqual(['once'])
	})

	it('pastes the same text again on a later paste', async () => {
		textarea.dispatchEvent(clipboardEvent('paste', 'again').event)
		await new Promise((resolve) => setTimeout(resolve, 0))
		textarea.dispatchEvent(clipboardEvent('paste', 'again').event)
		expect(sent).toEqual(['again', 'again'])
	})

	it('ignores a paste with no or empty text', () => {
		textarea.dispatchEvent(clipboardEvent('paste', null).event)
		textarea.dispatchEvent(clipboardEvent('paste', '').event)
		expect(sent).toEqual([])
	})

	it('puts the selection on the clipboard for the browser’s copy', () => {
		const { event, data } = clipboardEvent('copy', '')
		textarea.dispatchEvent(event)
		expect(event.defaultPrevented).toBe(true)
		expect(data.get('text/plain')).toBe('selected text')
	})
})
