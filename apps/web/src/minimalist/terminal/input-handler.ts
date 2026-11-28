import { ghosttyKey, type KeyInput, MODS } from './ghostty'

/**
 * Keyboard, paste and IME input for the terminal, ported in shape from coder/ghostty-web's
 * lib/input-handler.ts (MIT). A hidden textarea holds focus so the browser delivers key, paste and
 * composition events; key presses go through libghostty's key encoder, so the bytes follow the
 * terminal's modes (application cursor keys, the Kitty keyboard protocol and the like).
 *
 * Keyboard ownership while the terminal has focus:
 * - ⌘-chords bubble, so the app's shortcuts and ⌘C / ⌘V keep working.
 * - ⌃` bubbles, so the app can move focus between the terminal and the composer.
 * - ⌃⇧C copies the selection and ⌃⇧V pastes, for platforms without ⌘.
 * - Every other key goes to the shell and is preventDefault-ed, which the app's global shortcut
 *   listener respects.
 */
export interface InputTarget {
	encodeKey(input: KeyInput): Uint8Array
	/** Pasted text, framed for the terminal's paste mode. */
	encodePaste(text: string): Uint8Array
	send(bytes: Uint8Array): void
	/** Copy the selection to the clipboard; false when nothing is selected. */
	copySelection?(): boolean
	/** The selection as text, for the browser's copy event; '' for none. */
	selectionText?(): string
	/** The IME composition started (true) or ended (false). */
	onComposition?(composing: boolean): void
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

/** ⌃` (with no other modifier): the app's terminal shortcut. */
export function isTerminalToggle(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey'>) {
	return event.ctrlKey && !event.metaKey && !event.altKey && (event.key === '`' || event.code === 'Backquote')
}

/** ⌃⇧C / ⌃⇧V: copy and paste where there is no ⌘ key. */
function clipboardChord(event: KeyboardEvent): 'copy' | 'paste' | null {
	if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return null
	if (event.code === 'KeyC') return 'copy'
	if (event.code === 'KeyV') return 'paste'
	return null
}

/** The key input for a keydown, or null for one the terminal leaves to the browser and the app. */
export function keyInput(event: KeyboardEvent): KeyInput | null {
	// Composition (IME, dead keys) delivers its text through the textarea instead.
	if (event.isComposing || event.keyCode === 229 || event.key === 'Dead') return null
	if (event.metaKey || isTerminalToggle(event)) return null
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

/** Wire `textarea` to `target`; returns a function that removes the listeners. */
export function attachInput(textarea: HTMLTextAreaElement, target: InputTarget): () => void {
	let composing = false
	// One commit or paste can reach us twice: compositionend then input, or paste then
	// insertFromPaste. Remember what was just sent until the browser finishes the current task.
	let justSent: string | null = null
	const remember = (text: string) => {
		justSent = text
		setTimeout(() => {
			if (justSent === text) justSent = null
		}, 0)
	}
	const sendText = (text: string) => {
		if (!text || text === justSent) return
		remember(text)
		target.send(encoder.encode(text))
	}
	const paste = (text: string) => {
		if (!text || text === justSent) return
		remember(text)
		const bytes = target.encodePaste(text)
		if (bytes.length > 0) target.send(bytes)
	}
	const onKeyDown = (event: KeyboardEvent) => {
		const chord = clipboardChord(event)
		if (chord === 'copy') {
			event.preventDefault()
			target.copySelection?.()
			return
		}
		// The browser turns ⌃⇧V into a plain-text paste event; let it.
		if (chord === 'paste') return
		const input = keyInput(event)
		if (!input) return
		event.preventDefault()
		const bytes = target.encodeKey(input)
		if (bytes.length > 0) target.send(bytes)
	}
	const onPaste = (event: ClipboardEvent) => {
		event.preventDefault()
		paste(event.clipboardData?.getData('text/plain') ?? '')
	}
	const onCopy = (event: ClipboardEvent) => {
		const text = target.selectionText?.() ?? ''
		if (!text || !event.clipboardData) return
		event.preventDefault()
		event.clipboardData.setData('text/plain', text)
	}
	const onBeforeInput = (event: InputEvent) => {
		// Some platforms (Android, some IMEs) only report pastes this way.
		if (event.inputType === 'insertFromPaste' && event.data) {
			event.preventDefault()
			paste(event.data)
		}
	}
	const onCompositionStart = () => {
		composing = true
		target.onComposition?.(true)
	}
	const onCompositionEnd = (event: CompositionEvent) => {
		composing = false
		target.onComposition?.(false)
		sendText(event.data)
		textarea.value = ''
	}
	// Text that arrives without a keydown we handled: an IME commit, dictation, autocorrect.
	const onInput = (event: Event) => {
		if (composing || (event instanceof InputEvent && event.isComposing)) return
		const text = textarea.value
		textarea.value = ''
		sendText(text)
	}
	textarea.addEventListener('keydown', onKeyDown)
	textarea.addEventListener('paste', onPaste)
	textarea.addEventListener('copy', onCopy)
	textarea.addEventListener('beforeinput', onBeforeInput)
	textarea.addEventListener('compositionstart', onCompositionStart)
	textarea.addEventListener('compositionend', onCompositionEnd)
	textarea.addEventListener('input', onInput)
	return () => {
		textarea.removeEventListener('keydown', onKeyDown)
		textarea.removeEventListener('paste', onPaste)
		textarea.removeEventListener('copy', onCopy)
		textarea.removeEventListener('beforeinput', onBeforeInput)
		textarea.removeEventListener('compositionstart', onCompositionStart)
		textarea.removeEventListener('compositionend', onCompositionEnd)
		textarea.removeEventListener('input', onInput)
	}
}
