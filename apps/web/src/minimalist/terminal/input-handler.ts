import { ghosttyKey, type KeyInput, MODS } from './ghostty'

/**
 * Keyboard and paste input for the terminal, ported in shape from coder/ghostty-web's
 * lib/input-handler.ts (MIT). A hidden textarea holds focus so the browser delivers key, paste and
 * composition events; key presses go through libghostty's key encoder, so the bytes follow the
 * terminal's modes (application cursor keys and the like).
 *
 * ⌘-chords are left alone so the app's shortcuts (and ⌘C / ⌘V) keep working. Every key the
 * terminal sends is preventDefault-ed, which the app's global shortcut listener respects.
 */
export interface InputTarget {
	encodeKey(input: KeyInput): Uint8Array
	send(bytes: Uint8Array): void
}

const encoder = new TextEncoder()

/** The modifier bits of a keyboard event. */
export function keyMods(
	event: Pick<KeyboardEvent, 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey' | 'getModifierState'>,
) {
	let mods = 0
	if (event.shiftKey) mods |= MODS.shift
	if (event.ctrlKey) mods |= MODS.ctrl
	if (event.altKey) mods |= MODS.alt
	if (event.metaKey) mods |= MODS.super
	if (event.getModifierState?.('CapsLock')) mods |= MODS.capsLock
	if (event.getModifierState?.('NumLock')) mods |= MODS.numLock
	return mods
}

/** Whether a KeyboardEvent `key` is printable text: one code point, though possibly two UTF-16 units. */
function isSingleCharacter(key: string): boolean {
	const first = key.codePointAt(0)
	return first !== undefined && key.length === (first > 0xffff ? 2 : 1)
}

/** The key input for a keydown, or null for one the terminal leaves to the browser and the app. */
export function keyInput(event: KeyboardEvent): KeyInput | null {
	// Composition (IME, dead keys) delivers its text through the textarea instead.
	if (event.isComposing || event.keyCode === 229 || event.key === 'Dead') return null
	if (event.metaKey) return null
	const key = ghosttyKey(event.code)
	const text = isSingleCharacter(event.key) ? event.key : ''
	if (key === 0 && !text) return null
	const mods = keyMods(event)
	const letter = /^Key([A-Z])$/.exec(event.code)?.[1]
	const digit = /^Digit(\d)$/.exec(event.code)?.[1]
	const unshifted = letter ? letter.toLowerCase() : digit
	return {
		key,
		mods,
		// Shift is already in "A" or "!"; Option on a Mac may have composed the character too.
		consumedMods: text && event.shiftKey ? MODS.shift : 0,
		text,
		unshiftedCodepoint: unshifted ? (unshifted.codePointAt(0) ?? 0) : 0,
	}
}

/** Pasted text as the shell expects it: line breaks as carriage returns. */
export function pasteBytes(text: string): Uint8Array {
	return encoder.encode(text.replace(/\r?\n/g, '\r'))
}

/** Wire `textarea` to `target`; returns a function that removes the listeners. */
export function attachInput(textarea: HTMLTextAreaElement, target: InputTarget): () => void {
	const sendText = (text: string) => {
		if (text) target.send(encoder.encode(text))
	}
	const onKeyDown = (event: KeyboardEvent) => {
		const input = keyInput(event)
		if (!input) return
		event.preventDefault()
		const bytes = target.encodeKey(input)
		if (bytes.length > 0) target.send(bytes)
	}
	const onPaste = (event: ClipboardEvent) => {
		event.preventDefault()
		const text = event.clipboardData?.getData('text/plain') ?? ''
		if (text) target.send(pasteBytes(text))
	}
	// Text that arrives without a keydown we handled: an IME commit, dictation, autocorrect.
	const onCompositionEnd = (event: CompositionEvent) => {
		sendText(event.data)
		textarea.value = ''
	}
	const onInput = (event: Event) => {
		if (event instanceof InputEvent && event.isComposing) return
		sendText(textarea.value)
		textarea.value = ''
	}
	textarea.addEventListener('keydown', onKeyDown)
	textarea.addEventListener('paste', onPaste)
	textarea.addEventListener('compositionend', onCompositionEnd)
	textarea.addEventListener('input', onInput)
	return () => {
		textarea.removeEventListener('keydown', onKeyDown)
		textarea.removeEventListener('paste', onPaste)
		textarea.removeEventListener('compositionend', onCompositionEnd)
		textarea.removeEventListener('input', onInput)
	}
}
