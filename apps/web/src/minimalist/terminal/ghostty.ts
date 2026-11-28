/**
 * FFI for the official libghostty-vt WebAssembly module (vt-1.0.2, `ghostty-vt-1.0.2-small.wasm`).
 *
 * The structure follows coder/ghostty-web's lib/ghostty.ts (MIT, Copyright (c) 2025 Coder
 * Technologies Inc.), rewritten against the stable 1.0 exports: `ghostty_wasm_alloc`/`_free`,
 * opaque-handle slots, `ghostty_terminal_*`, the `ghostty_render_state_*` row and cell iterators,
 * and the key encoder. No patched Ghostty build is involved.
 *
 * Wasm memory can grow during any exported call, so every host-side access re-reads
 * `exports.memory.buffer` instead of holding on to a view.
 */

export const GHOSTTY_VT_VERSION = '1.0.2'
/** SHA-256 of ghostty-vt.wasm, from https://release.files.ghostty.org/libghostty-vt/1.0.2/SHA256SUMS. */
export const GHOSTTY_VT_WASM_SHA256 = 'db63f0ed3525b5b562bdc80158bdca2bbdc1e978f8db5baf28d0db56b3fbdc2a'

type Ptr = number

interface GhosttyExports {
	readonly memory: WebAssembly.Memory
	ghostty_wasm_alloc(len: number): Ptr
	ghostty_wasm_free(ptr: Ptr, len: number): void
	ghostty_wasm_alloc_opaque(): Ptr
	ghostty_wasm_free_opaque(slot: Ptr): void
	ghostty_wasm_take_opaque(slot: Ptr): Ptr

	ghostty_terminal_new(allocator: Ptr, out: Ptr, cols: number, rows: number): number
	ghostty_terminal_free(terminal: Ptr): void
	ghostty_terminal_resize(terminal: Ptr, cols: number, rows: number, cellWidth: number, cellHeight: number): number
	ghostty_terminal_vt_write(terminal: Ptr, data: Ptr, len: number): void

	ghostty_render_state_new(allocator: Ptr, out: Ptr): number
	ghostty_render_state_free(state: Ptr): void
	ghostty_render_state_update(state: Ptr, terminal: Ptr): number
	ghostty_render_state_clean(state: Ptr): number
	ghostty_render_state_get(state: Ptr, data: number, out: Ptr): number
	ghostty_render_state_row_iterator_new(allocator: Ptr, out: Ptr): number
	ghostty_render_state_row_iterator_free(iterator: Ptr): void
	ghostty_render_state_row_iterator_next(iterator: Ptr): number
	ghostty_render_state_row_iterator_next_dirty(iterator: Ptr, outY: Ptr): number
	ghostty_render_state_row_get(iterator: Ptr, data: number, out: Ptr): number
	ghostty_render_state_row_cells_new(allocator: Ptr, out: Ptr): number
	ghostty_render_state_row_cells_free(cells: Ptr): void
	ghostty_render_state_row_cells_next(cells: Ptr): number
	ghostty_render_state_row_cells_get(cells: Ptr, data: number, out: Ptr): number

	ghostty_key_encoder_new(allocator: Ptr, out: Ptr): number
	ghostty_key_encoder_free(encoder: Ptr): void
	ghostty_key_encoder_set_from_terminal(encoder: Ptr, terminal: Ptr): number
	ghostty_key_encoder_encode(encoder: Ptr, event: Ptr, buf: Ptr, len: number, outWritten: Ptr): number
	ghostty_key_event_new(allocator: Ptr, out: Ptr): number
	ghostty_key_event_free(event: Ptr): void
	ghostty_key_event_set_action(event: Ptr, action: number): number
	ghostty_key_event_set_key(event: Ptr, key: number): number
	ghostty_key_event_set_mods(event: Ptr, mods: number): number
	ghostty_key_event_set_consumed_mods(event: Ptr, mods: number): number
	ghostty_key_event_set_utf8(event: Ptr, string: Ptr): number
	ghostty_key_event_set_unshifted_codepoint(event: Ptr, codepoint: number): number
}

// GhosttyResult (types.h)
const SUCCESS = 0
const OUT_OF_SPACE = -3

// GhosttyRenderStateData (render.h)
const RS_COLS = 1
const RS_ROWS = 2
const RS_DIRTY = 3
const RS_ROW_ITERATOR = 4
const RS_CURSOR_VISIBLE = 11
const RS_CURSOR_VIEWPORT_HAS_VALUE = 14
const RS_CURSOR_VIEWPORT_X = 15
const RS_CURSOR_VIEWPORT_Y = 16
// GhosttyRenderStateRowData
const ROW_CELLS = 3
// GhosttyRenderStateRowCellsData
const CELL_GRAPHEMES_UTF8 = 9

/** GhosttyMods (key/event.h). */
export const MODS = { shift: 1, ctrl: 2, alt: 4, super: 8, capsLock: 16, numLock: 32 } as const
/** GhosttyKeyAction. */
export const KEY_ACTION = { release: 0, press: 1, repeat: 2 } as const

/**
 * GhosttyKey values are the W3C UI Events `code` values in the order key/event.h lists them, so a
 * KeyboardEvent's `code` maps to its index here.
 */
const KEY_CODES: readonly string[] = [
	'',
	'Backquote',
	'Backslash',
	'BracketLeft',
	'BracketRight',
	'Comma',
	...Array.from({ length: 10 }, (_, digit) => `Digit${digit}`),
	'Equal',
	'IntlBackslash',
	'IntlRo',
	'IntlYen',
	...Array.from({ length: 26 }, (_, letter) => `Key${String.fromCharCode(65 + letter)}`),
	'Minus',
	'Period',
	'Quote',
	'Semicolon',
	'Slash',
	'AltLeft',
	'AltRight',
	'Backspace',
	'CapsLock',
	'ContextMenu',
	'ControlLeft',
	'ControlRight',
	'Enter',
	'MetaLeft',
	'MetaRight',
	'ShiftLeft',
	'ShiftRight',
	'Space',
	'Tab',
	'Convert',
	'KanaMode',
	'NonConvert',
	'Delete',
	'End',
	'Help',
	'Home',
	'Insert',
	'PageDown',
	'PageUp',
	'ArrowDown',
	'ArrowLeft',
	'ArrowRight',
	'ArrowUp',
	'NumLock',
	...Array.from({ length: 10 }, (_, digit) => `Numpad${digit}`),
	'NumpadAdd',
	'NumpadBackspace',
	'NumpadClear',
	'NumpadClearEntry',
	'NumpadComma',
	'NumpadDecimal',
	'NumpadDivide',
	'NumpadEnter',
	'NumpadEqual',
	'NumpadMemoryAdd',
	'NumpadMemoryClear',
	'NumpadMemoryRecall',
	'NumpadMemoryStore',
	'NumpadMemorySubtract',
	'NumpadMultiply',
	'NumpadParenLeft',
	'NumpadParenRight',
	'NumpadSubtract',
	'NumpadSeparator',
	'NumpadUp',
	'NumpadDown',
	'NumpadRight',
	'NumpadLeft',
	'NumpadBegin',
	'NumpadHome',
	'NumpadEnd',
	'NumpadInsert',
	'NumpadDelete',
	'NumpadPageUp',
	'NumpadPageDown',
	'Escape',
	...Array.from({ length: 25 }, (_, index) => `F${index + 1}`),
	'Fn',
	'FnLock',
	'PrintScreen',
	'ScrollLock',
	'Pause',
	'BrowserBack',
	'BrowserFavorites',
	'BrowserForward',
	'BrowserHome',
	'BrowserRefresh',
	'BrowserSearch',
	'BrowserStop',
	'Eject',
	'LaunchApp1',
	'LaunchApp2',
	'LaunchMail',
	'MediaPlayPause',
	'MediaSelect',
	'MediaStop',
	'MediaTrackNext',
	'MediaTrackPrevious',
	'Power',
	'Sleep',
	'AudioVolumeDown',
	'AudioVolumeMute',
	'AudioVolumeUp',
	'WakeUp',
	'Copy',
	'Cut',
	'Paste',
]
const KEYS_BY_CODE = new Map(KEY_CODES.map((code, value) => [code, value]))

/** The GhosttyKey for a KeyboardEvent `code`, or 0 (unidentified). */
export function ghosttyKey(code: string): number {
	return (code && KEYS_BY_CODE.get(code)) || 0
}

export type DirtyState = 'clean' | 'partial' | 'full'

/** One row of the viewport: the text of each cell ('' for an empty cell or the tail of a wide one). */
export interface FrameRow {
	readonly y: number
	readonly cells: readonly string[]
}

export interface Frame {
	readonly cols: number
	readonly rows: number
	readonly dirty: DirtyState
	/** The rows that changed since the last frame; every row when `dirty` is full. */
	readonly changed: readonly FrameRow[]
	/** The cursor's viewport cell, or null when it is hidden or scrolled out of view. */
	readonly cursor: { readonly x: number; readonly y: number } | null
}

export interface KeyInput {
	/** A GhosttyKey value, see {@link ghosttyKey}. */
	readonly key: number
	readonly mods: number
	/** Modifiers already applied to `text` (Shift for "A"). */
	readonly consumedMods?: number
	/** The text the key produces, without Ctrl or Alt applied; '' for none. */
	readonly text: string
	readonly unshiftedCodepoint?: number
	readonly action?: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A loaded libghostty-vt module. Create terminals from it. */
export class Ghostty {
	private constructor(readonly exports: GhosttyExports) {}

	/** Instantiate the module from its bytes. */
	static async load(bytes: BufferSource): Promise<Ghostty> {
		const { instance } = await WebAssembly.instantiate(bytes, {})
		if (!isGhosttyExports(instance.exports)) throw new Error('Not a libghostty-vt module')
		return new Ghostty(instance.exports)
	}

	createTerminal(cols: number, rows: number): GhosttyTerminal {
		return new GhosttyTerminal(this.exports, cols, rows)
	}
}

function isGhosttyExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & GhosttyExports {
	return (
		exports.memory instanceof WebAssembly.Memory &&
		typeof exports.ghostty_terminal_new === 'function' &&
		typeof exports.ghostty_render_state_new === 'function' &&
		typeof exports.ghostty_key_encoder_new === 'function'
	)
}

function check(result: number, what: string): void {
	if (result !== SUCCESS) throw new Error(`libghostty-vt: ${what} failed (${result})`)
}

/**
 * One terminal: its VT state, a render state to read frames from, and a key encoder that follows the
 * terminal's modes. Not thread-safe, like the handles it wraps.
 */
export class GhosttyTerminal {
	private readonly slot: Ptr
	private readonly handle: Ptr
	private readonly renderState: Ptr
	private readonly rowIterator: Ptr
	private readonly rowCells: Ptr
	private readonly keyEncoder: Ptr
	private readonly keyEvent: Ptr
	/** Out-parameters: [0] handle box, [8] GhosttyBuffer / GhosttyString, [24] scalar out, [32] size_t out. */
	private readonly scratch: Ptr
	private textBuffer: Ptr
	private textCapacity = 64
	private disposed = false

	constructor(
		private readonly exports: GhosttyExports,
		cols: number,
		rows: number,
	) {
		this.slot = exports.ghostty_wasm_alloc_opaque()
		this.scratch = exports.ghostty_wasm_alloc(64)
		this.textBuffer = exports.ghostty_wasm_alloc(this.textCapacity)
		if (!this.slot || !this.scratch || !this.textBuffer) throw new Error('libghostty-vt: out of memory')
		this.handle = this.create((out) => exports.ghostty_terminal_new(0, out, cols, rows), 'terminal_new')
		this.renderState = this.create((out) => exports.ghostty_render_state_new(0, out), 'render_state_new')
		this.rowIterator = this.create(
			(out) => exports.ghostty_render_state_row_iterator_new(0, out),
			'row_iterator_new',
		)
		this.rowCells = this.create((out) => exports.ghostty_render_state_row_cells_new(0, out), 'row_cells_new')
		this.keyEncoder = this.create((out) => exports.ghostty_key_encoder_new(0, out), 'key_encoder_new')
		this.keyEvent = this.create((out) => exports.ghostty_key_event_new(0, out), 'key_event_new')
	}

	private create(construct: (out: Ptr) => number, what: string): Ptr {
		check(construct(this.slot), what)
		return this.exports.ghostty_wasm_take_opaque(this.slot)
	}

	private view(): DataView {
		return new DataView(this.exports.memory.buffer)
	}

	private copyIn(bytes: Uint8Array): Ptr {
		const ptr = this.exports.ghostty_wasm_alloc(bytes.length)
		if (!ptr) throw new Error('libghostty-vt: out of memory')
		new Uint8Array(this.exports.memory.buffer).set(bytes, ptr)
		return ptr
	}

	/** Feed output from the PTY. */
	write(bytes: Uint8Array): void {
		if (this.disposed || bytes.length === 0) return
		const ptr = this.copyIn(bytes)
		this.exports.ghostty_terminal_vt_write(this.handle, ptr, bytes.length)
		this.exports.ghostty_wasm_free(ptr, bytes.length)
	}

	resize(cols: number, rows: number, cellWidthPx: number, cellHeightPx: number): void {
		if (this.disposed) return
		check(
			this.exports.ghostty_terminal_resize(
				this.handle,
				cols,
				rows,
				Math.max(1, Math.round(cellWidthPx)),
				Math.max(1, Math.round(cellHeightPx)),
			),
			'terminal_resize',
		)
	}

	private stateU16(data: number): number | null {
		const out = this.scratch + 24
		this.view().setUint32(out, 0, true)
		if (this.exports.ghostty_render_state_get(this.renderState, data, out) !== SUCCESS) return null
		return this.view().getUint16(out, true)
	}

	private stateBool(data: number): boolean {
		const out = this.scratch + 24
		this.view().setUint32(out, 0, true)
		return (
			this.exports.ghostty_render_state_get(this.renderState, data, out) === SUCCESS &&
			this.view().getUint8(out) !== 0
		)
	}

	private stateI32(data: number): number {
		const out = this.scratch + 24
		this.view().setInt32(out, 0, true)
		check(this.exports.ghostty_render_state_get(this.renderState, data, out), 'render_state_get')
		return this.view().getInt32(out, true)
	}

	/** The current cell's grapheme cluster as text. */
	private cellText(): string {
		const buffer = this.scratch + 8
		for (;;) {
			const view = this.view()
			view.setUint32(buffer, this.textBuffer, true)
			view.setUint32(buffer + 4, this.textCapacity, true)
			view.setUint32(buffer + 8, 0, true)
			const result = this.exports.ghostty_render_state_row_cells_get(this.rowCells, CELL_GRAPHEMES_UTF8, buffer)
			const length = this.view().getUint32(buffer + 8, true)
			if (result === OUT_OF_SPACE && length > this.textCapacity) {
				this.exports.ghostty_wasm_free(this.textBuffer, this.textCapacity)
				this.textCapacity = length
				this.textBuffer = this.exports.ghostty_wasm_alloc(length)
				continue
			}
			if (result !== SUCCESS || length === 0) return ''
			return decoder.decode(new Uint8Array(this.exports.memory.buffer, this.textBuffer, length))
		}
	}

	private rowCellTexts(): string[] {
		const box = this.scratch
		this.view().setUint32(box, this.rowCells, true)
		check(this.exports.ghostty_render_state_row_get(this.rowIterator, ROW_CELLS, box), 'row_get cells')
		const cells: string[] = []
		while (this.exports.ghostty_render_state_row_cells_next(this.rowCells)) cells.push(this.cellText())
		return cells
	}

	private prepareRows(): void {
		this.view().setUint32(this.scratch, this.rowIterator, true)
		check(this.exports.ghostty_render_state_get(this.renderState, RS_ROW_ITERATOR, this.scratch), 'row iterator')
	}

	/**
	 * Capture what changed since the last frame and mark it consumed: the documented 1.0 frame loop
	 * (update → dirty rows → cells → cursor → clean).
	 */
	frame(): Frame {
		check(this.exports.ghostty_render_state_update(this.renderState, this.handle), 'render_state_update')
		const cols = this.stateU16(RS_COLS) ?? 0
		const rows = this.stateU16(RS_ROWS) ?? 0
		const dirtyValue = this.stateI32(RS_DIRTY)
		const dirty: DirtyState = dirtyValue === 2 ? 'full' : dirtyValue === 1 ? 'partial' : 'clean'
		const changed: FrameRow[] = []
		if (dirty !== 'clean') {
			this.prepareRows()
			const outY = this.scratch + 32
			while (this.exports.ghostty_render_state_row_iterator_next_dirty(this.rowIterator, outY)) {
				const y = this.view().getUint16(outY, true)
				changed.push({ y, cells: this.rowCellTexts() })
			}
		}
		const cursor =
			this.stateBool(RS_CURSOR_VISIBLE) && this.stateBool(RS_CURSOR_VIEWPORT_HAS_VALUE)
				? { x: this.stateU16(RS_CURSOR_VIEWPORT_X) ?? 0, y: this.stateU16(RS_CURSOR_VIEWPORT_Y) ?? 0 }
				: null
		check(this.exports.ghostty_render_state_clean(this.renderState), 'render_state_clean')
		return { cols, rows, dirty, changed, cursor }
	}

	/** The viewport as plain text, one line per row with trailing blanks trimmed. */
	text(): string {
		check(this.exports.ghostty_render_state_update(this.renderState, this.handle), 'render_state_update')
		this.prepareRows()
		const lines: string[] = []
		while (this.exports.ghostty_render_state_row_iterator_next(this.rowIterator))
			lines.push(
				this.rowCellTexts()
					.map((cell) => cell || ' ')
					.join('')
					.trimEnd(),
			)
		return lines.join('\n')
	}

	/** The bytes a key press sends under the terminal's current modes; empty for keys that send nothing. */
	encodeKey(input: KeyInput): Uint8Array {
		if (this.disposed) return new Uint8Array()
		const { exports } = this
		const event = this.keyEvent
		check(
			exports.ghostty_key_encoder_set_from_terminal(this.keyEncoder, this.handle),
			'key_encoder_set_from_terminal',
		)
		exports.ghostty_key_event_set_action(event, input.action ?? KEY_ACTION.press)
		exports.ghostty_key_event_set_key(event, input.key)
		exports.ghostty_key_event_set_mods(event, input.mods)
		exports.ghostty_key_event_set_consumed_mods(event, input.consumedMods ?? 0)
		exports.ghostty_key_event_set_unshifted_codepoint(event, input.unshiftedCodepoint ?? 0)
		const text = encoder.encode(input.text)
		const textPtr = text.length > 0 ? this.copyIn(text) : 0
		const string = this.scratch + 8
		const view = this.view()
		view.setUint32(string, textPtr, true)
		view.setUint32(string + 4, text.length, true)
		try {
			exports.ghostty_key_event_set_utf8(event, string)
			const written = this.scratch + 32
			let capacity = 32
			for (;;) {
				const size = capacity
				const out = exports.ghostty_wasm_alloc(size)
				try {
					const result = exports.ghostty_key_encoder_encode(this.keyEncoder, event, out, size, written)
					const length = this.view().getUint32(written, true)
					if (result === OUT_OF_SPACE && length > size) {
						capacity = length
						continue
					}
					check(result, 'key_encoder_encode')
					return new Uint8Array(this.exports.memory.buffer, out, length).slice()
				} finally {
					exports.ghostty_wasm_free(out, size)
				}
			}
		} finally {
			// The event borrows the text: clear it before the text is freed.
			this.view().setUint32(string, 0, true)
			this.view().setUint32(string + 4, 0, true)
			exports.ghostty_key_event_set_utf8(event, string)
			if (textPtr) exports.ghostty_wasm_free(textPtr, text.length)
		}
	}

	dispose(): void {
		if (this.disposed) return
		this.disposed = true
		const { exports } = this
		exports.ghostty_key_event_free(this.keyEvent)
		exports.ghostty_key_encoder_free(this.keyEncoder)
		exports.ghostty_render_state_row_cells_free(this.rowCells)
		exports.ghostty_render_state_row_iterator_free(this.rowIterator)
		exports.ghostty_render_state_free(this.renderState)
		exports.ghostty_terminal_free(this.handle)
		exports.ghostty_wasm_free(this.textBuffer, this.textCapacity)
		exports.ghostty_wasm_free(this.scratch, 64)
		exports.ghostty_wasm_free_opaque(this.slot)
	}
}
