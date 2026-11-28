/**
 * FFI for the official libghostty-vt WebAssembly module (vt-1.0.2, `ghostty-vt-1.0.2-small.wasm`).
 *
 * The structure follows coder/ghostty-web's lib/ghostty.ts (MIT, Copyright (c) 2025 Coder
 * Technologies Inc.), rewritten against the stable 1.0 exports: `ghostty_wasm_alloc`/`_free`,
 * opaque-handle slots, `ghostty_terminal_*`, the `ghostty_render_state_*` row and cell iterators,
 * the key, mouse, focus and paste encoders, selections and the formatter. No patched Ghostty build
 * is involved.
 *
 * Wasm memory can grow during any exported call, so every host-side access re-reads
 * `exports.memory.buffer` instead of holding on to a view. Struct layouts below come from the
 * module's own `ghostty_type_json()` manifest for wasm32; structs passed by value travel as a
 * pointer to a copy, which is how the wasm32 C ABI passes them.
 */

export const GHOSTTY_VT_VERSION = '1.0.2'
/** SHA-256 of ghostty-vt.wasm, from https://release.files.ghostty.org/libghostty-vt/1.0.2/SHA256SUMS. */
export const GHOSTTY_VT_WASM_SHA256 = 'db63f0ed3525b5b562bdc80158bdca2bbdc1e978f8db5baf28d0db56b3fbdc2a'

type Ptr = number

interface GhosttyExports {
	readonly memory: WebAssembly.Memory
	readonly __indirect_function_table: WebAssembly.Table
	ghostty_wasm_alloc(len: number): Ptr
	ghostty_wasm_free(ptr: Ptr, len: number): void
	ghostty_wasm_alloc_opaque(): Ptr
	ghostty_wasm_free_opaque(slot: Ptr): void
	ghostty_wasm_take_opaque(slot: Ptr): Ptr

	ghostty_terminal_new(allocator: Ptr, out: Ptr, cols: number, rows: number): number
	ghostty_terminal_free(terminal: Ptr): void
	ghostty_terminal_resize(terminal: Ptr, cols: number, rows: number, cellWidth: number, cellHeight: number): number
	ghostty_terminal_set(terminal: Ptr, option: number, value: Ptr): number
	ghostty_terminal_get(terminal: Ptr, data: number, out: Ptr): number
	ghostty_terminal_vt_write(terminal: Ptr, data: Ptr, len: number): void
	ghostty_terminal_scroll_viewport(terminal: Ptr, behavior: Ptr): number
	ghostty_terminal_grid_ref(terminal: Ptr, point: Ptr, outRef: Ptr): number
	ghostty_terminal_select_word(terminal: Ptr, options: Ptr, outSelection: Ptr): number
	ghostty_terminal_select_line(terminal: Ptr, options: Ptr, outSelection: Ptr): number
	ghostty_cell_get(cell: bigint, data: number, out: Ptr): number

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

	ghostty_formatter_terminal_new(allocator: Ptr, out: Ptr, terminal: Ptr): number
	ghostty_formatter_free(formatter: Ptr): void
	ghostty_formatter_set(formatter: Ptr, option: number, value: Ptr): number
	ghostty_formatter_format_buf(formatter: Ptr, buf: Ptr, len: number, outWritten: Ptr): number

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

	ghostty_mouse_encoder_new(allocator: Ptr, out: Ptr): number
	ghostty_mouse_encoder_free(encoder: Ptr): void
	ghostty_mouse_encoder_set(encoder: Ptr, option: number, value: Ptr): number
	ghostty_mouse_encoder_set_from_terminal(encoder: Ptr, terminal: Ptr): number
	ghostty_mouse_encoder_encode(encoder: Ptr, event: Ptr, buf: Ptr, len: number, outWritten: Ptr): number
	ghostty_mouse_event_new(allocator: Ptr, out: Ptr): number
	ghostty_mouse_event_free(event: Ptr): void
	ghostty_mouse_event_set_action(event: Ptr, action: number): number
	ghostty_mouse_event_set_button(event: Ptr, button: number): number
	ghostty_mouse_event_clear_button(event: Ptr): number
	ghostty_mouse_event_set_mods(event: Ptr, mods: number): number
	ghostty_mouse_event_set_position(event: Ptr, position: Ptr): number

	ghostty_focus_encode(event: number, buf: Ptr, len: number, outWritten: Ptr): number
	ghostty_paste_encode(data: Ptr, len: number, bracketed: number, buf: Ptr, bufLen: number, outWritten: Ptr): number
}

// GhosttyResult (types.h)
const SUCCESS = 0
const OUT_OF_SPACE = -3

// GhosttyTerminalOption (terminal.h)
const OPT_WRITE_PTY = 2
const OPT_COLOR_FOREGROUND = 12
const OPT_COLOR_BACKGROUND = 13
const OPT_COLOR_CURSOR = 14
const OPT_COLOR_PALETTE = 15
const OPT_SELECTION = 22
const OPT_SCROLLBACK_MAX_BYTES = 28
// GhosttyTerminalData
const TD_COLS = 1
const TD_ROWS = 2
const TD_ACTIVE_SCREEN = 6
const TD_SCROLLBAR = 9
const TD_MOUSE_TRACKING = 11
const TD_SELECTION = 31
const TD_VIEWPORT_ACTIVE = 32
const TD_MODE = 37
// GhosttyTerminalScrollViewportTag
const SCROLL_TOP = 0
const SCROLL_BOTTOM = 1
const SCROLL_DELTA = 2
// GhosttyPointTag
const POINT_SCREEN = 2

// GhosttyRenderStateData (render.h)
const RS_COLS = 1
const RS_ROWS = 2
const RS_DIRTY = 3
const RS_ROW_ITERATOR = 4
const RS_CURSOR = 18
const RS_COLORS = 19
// GhosttyRenderStateRowData
const ROW_CELLS = 3
const ROW_SELECTION = 4
// GhosttyRenderStateRowCellsData
const CELL_RAW = 1
const CELL_STYLE = 2
const CELL_BG_COLOR = 5
const CELL_FG_COLOR = 6
const CELL_HAS_STYLING = 8
const CELL_GRAPHEMES_UTF8 = 9
// GhosttyCellData (screen.h)
const CELL_DATA_WIDE = 3

// GhosttyFormatterOption (formatter.h)
const FORMAT_UNWRAP = 2
const FORMAT_SELECTION = 4

// GhosttyMouseEncoderOption (mouse/encoder.h)
const MOUSE_OPT_SIZE = 3
const MOUSE_OPT_ANY_BUTTON_PRESSED = 4
const MOUSE_OPT_TRACK_LAST_CELL = 5

// Sized structs and their wasm32 sizes, from ghostty_type_json().
const SIZEOF_RENDER_STATE_CURSOR = 20
const SIZEOF_RENDER_STATE_COLORS = 784
const SIZEOF_ROW_SELECTION = 8
const SIZEOF_SELECT_WORD_OPTIONS = 20
const SIZEOF_SELECT_LINE_OPTIONS = 24
const SIZEOF_MOUSE_ENCODER_SIZE = 36

/**
 * Offsets into each terminal's scratch block, one region per out-parameter so calls never trample
 * each other's results. All regions are 8-byte aligned.
 */
const S = {
	box: 0, // opaque handle / pointer (8)
	buffer: 8, // GhosttyBuffer or GhosttyString (12)
	scalar: 24, // small scalar out (8)
	size: 32, // size_t / uint16 out (8)
	style: 40, // GhosttyStyle (16)
	rgb: 56, // GhosttyColorRgb (3)
	cursor: 64, // GhosttyRenderStateCursor (20)
	rowSelection: 88, // GhosttyRenderStateRowSelection (8)
	raw: 96, // GhosttyCell (u64)
	cellOut: 104, // ghostty_cell_get out (4)
	point: 112, // GhosttyPoint (24, align 8)
	selection: 136, // GhosttySelection (20)
	options: 160, // select word/line options (24)
	position: 184, // GhosttyMousePosition (8)
	scroll: 192, // GhosttyTerminalScrollViewport (24, align 8)
	scrollbar: 216, // GhosttyTerminalScrollbar (24, align 8)
	mode: 240, // GhosttyTerminalModeConfig (4)
	mouseSize: 248, // GhosttyMouseEncoderSize (36)
	end: 288,
} as const

/** GhosttyMods (key/event.h). */
export const MODS = { shift: 1, ctrl: 2, alt: 4, super: 8, capsLock: 16, numLock: 32 } as const
/** GhosttyKeyAction. */
export const KEY_ACTION = { release: 0, press: 1, repeat: 2 } as const
/** GhosttyMouseAction (mouse/event.h). */
export const MOUSE_ACTION = { press: 0, release: 1, motion: 2 } as const
/** GhosttyMouseButton; four and five are the wheel. */
export const MOUSE_BUTTON = { left: 1, right: 2, middle: 3, wheelUp: 4, wheelDown: 5 } as const
/** GhosttyStyleFlags (style.h); the underline kind sits in bits 8–10. */
export const STYLE = {
	bold: 1 << 0,
	italic: 1 << 1,
	faint: 1 << 2,
	blink: 1 << 3,
	inverse: 1 << 4,
	invisible: 1 << 5,
	strikethrough: 1 << 6,
	overline: 1 << 7,
	underlineShift: 8,
	underlineMask: 0x7 << 8,
} as const
/** GhosttySgrUnderline. */
export const UNDERLINE = { none: 0, single: 1, double: 2, curly: 3, dotted: 4, dashed: 5 } as const
/** GhosttyCellWide. */
export const WIDE = { narrow: 0, wide: 1, spacerTail: 2, spacerHead: 3 } as const
/** DEC private modes the embedder reads. */
export const MODE = {
	cursorKeys: 1,
	focusEvents: 1004,
	alternateScroll: 1007,
	bracketedPaste: 2004,
} as const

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

/** A colour as 0xRRGGBB. */
export type Rgb = number

/** One cell of a frame row. */
export interface FrameCell {
	/** The cell's grapheme cluster; '' for an empty cell or the tail of a wide one. */
	readonly text: string
	/** One of {@link WIDE}: a wide cell is followed by a spacer tail that draws nothing. */
	readonly wide: number
	/** The resolved foreground, or null for the default. Inverse is not applied. */
	readonly fg: Rgb | null
	/** The resolved background, or null for the default. Inverse is not applied. */
	readonly bg: Rgb | null
	/** {@link STYLE} flags, with the underline kind in its bits. */
	readonly flags: number
	/** The underline colour when the program set one. */
	readonly underline: Rgb | null
	readonly selected: boolean
}

/** One row of the viewport. */
export interface FrameRow {
	readonly y: number
	readonly cells: readonly FrameCell[]
}

export type CursorStyle = 'bar' | 'block' | 'underline' | 'block_hollow'

export interface FrameCursor {
	readonly x: number
	readonly y: number
	readonly style: CursorStyle
	readonly blinking: boolean
	/** The cursor sits on the tail of a wide character. */
	readonly wideTail: boolean
}

/** The colours the frame was resolved against, including any the program changed (OSC 4/10/11/12). */
export interface FrameColors {
	readonly foreground: Rgb
	readonly background: Rgb
	readonly cursor: Rgb | null
	readonly palette: readonly Rgb[]
}

export interface Frame {
	readonly cols: number
	readonly rows: number
	readonly dirty: DirtyState
	/** The rows that changed since the last frame; every row when `dirty` is full. */
	readonly changed: readonly FrameRow[]
	/** The cursor's viewport cell, or null when it is hidden or scrolled out of view. */
	readonly cursor: FrameCursor | null
	readonly colors: FrameColors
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

export interface MouseInput {
	/** One of {@link MOUSE_ACTION}. */
	readonly action: number
	/** One of {@link MOUSE_BUTTON}, or null for motion with no button. */
	readonly button: number | null
	readonly mods: number
	/** Position in pixels from the top-left of the cell grid. */
	readonly x: number
	readonly y: number
	readonly anyButtonPressed: boolean
}

/** The grid's geometry in whole pixels, as the mouse encoder needs it. */
export interface MouseGeometry {
	readonly cellWidth: number
	readonly cellHeight: number
}

/** A cell in screen coordinates: row 0 is the oldest line of scrollback. */
export interface ScreenPoint {
	readonly x: number
	readonly y: number
}

export interface Scrollbar {
	/** Rows in scrollback plus the active screen. */
	readonly total: number
	/** The first row the viewport shows. */
	readonly offset: number
	/** Rows in the viewport. */
	readonly len: number
}

export interface TerminalColors {
	readonly foreground: Rgb
	readonly background: Rgb
	readonly cursor: Rgb | null
	/** 256 entries. */
	readonly palette: readonly Rgb[]
}

export interface TerminalOptions {
	/** Scrollback cap in bytes; libghostty keeps whole pages of about 400 KB. */
	readonly scrollbackBytes?: number
}

const CURSOR_STYLES: readonly CursorStyle[] = ['bar', 'block', 'underline', 'block_hollow']

const BLANK: FrameCell = Object.freeze({
	text: '',
	wide: WIDE.narrow,
	fg: null,
	bg: null,
	flags: 0,
	underline: null,
	selected: false,
})
const BLANK_SELECTED: FrameCell = Object.freeze({ ...BLANK, selected: true })

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * A wasm function that calls `fn`, so libghostty can call back into JavaScript through its function
 * table. Tables only hold wasm functions, so this compiles a three-section module that imports `fn`
 * and re-exports it with the C signature: `params` i32 arguments and an optional i32 result.
 */
function wasmCallback(fn: (...args: number[]) => number | void, params: number, returnsValue: boolean) {
	const type = [0x60, params, ...Array.from({ length: params }, () => 0x7f)]
	if (returnsValue) type.push(1, 0x7f)
	else type.push(0)
	const section = (id: number, body: number[]) => [id, body.length, ...body]
	const bytes = new Uint8Array([
		...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
		...section(1, [1, ...type]),
		...section(2, [1, 1, 0x65, 1, 0x66, 0x00, 0x00]), // import "e" "f" (func (type 0))
		...section(7, [1, 1, 0x66, 0x00, 0x00]), // export "f" (func 0)
	])
	const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: { f: fn } })
	return instance.exports.f
}

/** A loaded libghostty-vt module. Create terminals from it. */
export class Ghostty {
	/** Terminals by handle, so the shared WRITE_PTY callback can find the one that wrote. */
	private readonly terminals = new Map<Ptr, GhosttyTerminal>()
	/** The function-table index of the WRITE_PTY callback, or null if it couldn't be installed. */
	readonly writePtyCallback: number | null

	private constructor(readonly exports: GhosttyExports) {
		this.writePtyCallback = this.installWritePty()
	}

	/** Instantiate the module from its bytes. */
	static async load(bytes: BufferSource): Promise<Ghostty> {
		const { instance } = await WebAssembly.instantiate(bytes, {})
		if (!isGhosttyExports(instance.exports)) throw new Error('Not a libghostty-vt module')
		return new Ghostty(instance.exports)
	}

	private installWritePty(): number | null {
		const table = this.exports.__indirect_function_table
		try {
			// GhosttyTerminalWritePtyFn(terminal, userdata, data, len). Runs inside vt_write: copy the
			// bytes out before returning, and never write back into the terminal from here.
			const callback = wasmCallback(
				(terminal, _userdata, data, len) => {
					const bytes = new Uint8Array(this.exports.memory.buffer, data, len).slice()
					this.terminals.get(terminal)?.handlePtyWrite(bytes)
				},
				4,
				false,
			)
			const index = table.grow(1)
			table.set(index, callback)
			return index
		} catch {
			return null
		}
	}

	createTerminal(cols: number, rows: number, options: TerminalOptions = {}): GhosttyTerminal {
		const terminal = new GhosttyTerminal(this.exports, cols, rows, options, this.writePtyCallback)
		this.terminals.set(terminal.handle, terminal)
		terminal.onDispose = () => this.terminals.delete(terminal.handle)
		return terminal
	}
}

function isGhosttyExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & GhosttyExports {
	return (
		exports.memory instanceof WebAssembly.Memory &&
		exports.__indirect_function_table instanceof WebAssembly.Table &&
		typeof exports.ghostty_terminal_new === 'function' &&
		typeof exports.ghostty_render_state_new === 'function' &&
		typeof exports.ghostty_key_encoder_new === 'function' &&
		typeof exports.ghostty_mouse_encoder_new === 'function'
	)
}

function check(result: number, what: string): void {
	if (result !== SUCCESS) throw new Error(`libghostty-vt: ${what} failed (${result})`)
}

/** The standard xterm 256-colour palette, used for entries 16–255 and as a fallback. */
export function xtermPalette(): Rgb[] {
	const base16 = [
		0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00,
		0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff,
	]
	const level = (n: number) => (n === 0 ? 0 : 55 + n * 40)
	const cube: Rgb[] = []
	for (let r = 0; r < 6; r++)
		for (let g = 0; g < 6; g++) for (let b = 0; b < 6; b++) cube.push((level(r) << 16) | (level(g) << 8) | level(b))
	const gray = Array.from({ length: 24 }, (_, index) => {
		const value = 8 + index * 10
		return (value << 16) | (value << 8) | value
	})
	return [...base16, ...cube, ...gray]
}

/**
 * One terminal: its VT state, a render state to read frames from, key and mouse encoders that follow
 * the terminal's modes, and a formatter for copying. Not thread-safe, like the handles it wraps.
 */
export class GhosttyTerminal {
	readonly handle: Ptr
	private readonly slot: Ptr
	private readonly renderState: Ptr
	private readonly rowIterator: Ptr
	private readonly rowCells: Ptr
	private readonly keyEncoder: Ptr
	private readonly keyEvent: Ptr
	private readonly mouseEncoder: Ptr
	private readonly mouseEvent: Ptr
	private readonly formatter: Ptr
	private readonly scratch: Ptr
	private readonly colorsBuffer: Ptr
	private textBuffer: Ptr
	private textCapacity = 64
	private colors: FrameColors = {
		foreground: 0xffffff,
		background: 0x000000,
		cursor: null,
		palette: xtermPalette(),
	}
	private disposed = false
	/** Bytes the terminal answers with (DA, DSR, cursor position and the like), for the PTY. */
	onPtyWrite: ((bytes: Uint8Array) => void) | null = null
	/** @internal */
	onDispose: (() => void) | null = null

	constructor(
		private readonly exports: GhosttyExports,
		cols: number,
		rows: number,
		options: TerminalOptions = {},
		writePtyCallback: number | null = null,
	) {
		this.slot = exports.ghostty_wasm_alloc_opaque()
		this.scratch = exports.ghostty_wasm_alloc(S.end)
		this.colorsBuffer = exports.ghostty_wasm_alloc(SIZEOF_RENDER_STATE_COLORS)
		this.textBuffer = exports.ghostty_wasm_alloc(this.textCapacity)
		if (!this.slot || !this.scratch || !this.colorsBuffer || !this.textBuffer)
			throw new Error('libghostty-vt: out of memory')
		this.handle = this.create((out) => exports.ghostty_terminal_new(0, out, cols, rows), 'terminal_new')
		this.renderState = this.create((out) => exports.ghostty_render_state_new(0, out), 'render_state_new')
		this.rowIterator = this.create(
			(out) => exports.ghostty_render_state_row_iterator_new(0, out),
			'row_iterator_new',
		)
		this.rowCells = this.create((out) => exports.ghostty_render_state_row_cells_new(0, out), 'row_cells_new')
		this.keyEncoder = this.create((out) => exports.ghostty_key_encoder_new(0, out), 'key_encoder_new')
		this.keyEvent = this.create((out) => exports.ghostty_key_event_new(0, out), 'key_event_new')
		this.mouseEncoder = this.create((out) => exports.ghostty_mouse_encoder_new(0, out), 'mouse_encoder_new')
		this.mouseEvent = this.create((out) => exports.ghostty_mouse_event_new(0, out), 'mouse_event_new')
		this.formatter = this.create(
			(out) => exports.ghostty_formatter_terminal_new(0, out, this.handle),
			'formatter_terminal_new',
		)
		if (writePtyCallback !== null)
			check(exports.ghostty_terminal_set(this.handle, OPT_WRITE_PTY, writePtyCallback), 'set write_pty')
		const view = this.view()
		// Report motion only when the pointer enters a new cell, as xterm does.
		view.setUint8(this.scratch + S.scalar, 1)
		exports.ghostty_mouse_encoder_set(this.mouseEncoder, MOUSE_OPT_TRACK_LAST_CELL, this.scratch + S.scalar)
		// Copy whole lines the program wrapped, like Ghostty does.
		view.setUint8(this.scratch + S.scalar, 1)
		exports.ghostty_formatter_set(this.formatter, FORMAT_UNWRAP, this.scratch + S.scalar)
		if (options.scrollbackBytes !== undefined) {
			view.setUint32(this.scratch + S.size, options.scrollbackBytes, true)
			exports.ghostty_terminal_set(this.handle, OPT_SCROLLBACK_MAX_BYTES, this.scratch + S.size)
		}
	}

	private create(construct: (out: Ptr) => number, what: string): Ptr {
		check(construct(this.slot), what)
		return this.exports.ghostty_wasm_take_opaque(this.slot)
	}

	private view(): DataView {
		return new DataView(this.exports.memory.buffer)
	}

	private at(region: keyof typeof S): Ptr {
		return this.scratch + S[region]
	}

	private copyIn(bytes: Uint8Array): Ptr {
		const ptr = this.exports.ghostty_wasm_alloc(bytes.length)
		if (!ptr) throw new Error('libghostty-vt: out of memory')
		new Uint8Array(this.exports.memory.buffer).set(bytes, ptr)
		return ptr
	}

	/** @internal Called by the module's WRITE_PTY callback. */
	handlePtyWrite(bytes: Uint8Array): void {
		if (!this.disposed) this.onPtyWrite?.(bytes)
	}

	/**
	 * Run an encoder that writes into a caller buffer and reports the size it needs, growing the
	 * buffer until it fits.
	 */
	private encodeInto(run: (buf: Ptr, len: number, written: Ptr) => number, what: string, capacity = 64): Uint8Array {
		const written = this.at('size')
		for (;;) {
			const size = capacity
			const out = this.exports.ghostty_wasm_alloc(size)
			try {
				this.view().setUint32(written, 0, true)
				const result = run(out, size, written)
				const length = this.view().getUint32(written, true)
				if (result === OUT_OF_SPACE && length > size) {
					capacity = length
					continue
				}
				check(result, what)
				return new Uint8Array(this.exports.memory.buffer, out, length).slice()
			} finally {
				this.exports.ghostty_wasm_free(out, size)
			}
		}
	}

	/** Feed output from the PTY. Replies the output asks for arrive through {@link onPtyWrite}. */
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

	/**
	 * Set the default colours: what unstyled text uses, what OSC 10/11 queries report, and the palette
	 * that palette-indexed styles resolve through. Programs can still override them with OSC 4/10/11.
	 */
	setColors(colors: TerminalColors): void {
		if (this.disposed) return
		const { exports } = this
		const rgb = this.at('rgb')
		const writeRgb = (ptr: Ptr, color: Rgb) => {
			const view = this.view()
			view.setUint8(ptr, (color >> 16) & 0xff)
			view.setUint8(ptr + 1, (color >> 8) & 0xff)
			view.setUint8(ptr + 2, color & 0xff)
		}
		writeRgb(rgb, colors.foreground)
		exports.ghostty_terminal_set(this.handle, OPT_COLOR_FOREGROUND, rgb)
		writeRgb(rgb, colors.background)
		exports.ghostty_terminal_set(this.handle, OPT_COLOR_BACKGROUND, rgb)
		if (colors.cursor === null) exports.ghostty_terminal_set(this.handle, OPT_COLOR_CURSOR, 0)
		else {
			writeRgb(rgb, colors.cursor)
			exports.ghostty_terminal_set(this.handle, OPT_COLOR_CURSOR, rgb)
		}
		const palette = this.colorsBuffer
		for (let index = 0; index < 256; index++) writeRgb(palette + index * 3, colors.palette[index] ?? 0)
		exports.ghostty_terminal_set(this.handle, OPT_COLOR_PALETTE, palette)
	}

	private readRgb(ptr: Ptr): Rgb {
		const view = this.view()
		return (view.getUint8(ptr) << 16) | (view.getUint8(ptr + 1) << 8) | view.getUint8(ptr + 2)
	}

	private stateU16(data: number): number | null {
		const out = this.at('scalar')
		this.view().setUint32(out, 0, true)
		if (this.exports.ghostty_render_state_get(this.renderState, data, out) !== SUCCESS) return null
		return this.view().getUint16(out, true)
	}

	private stateI32(data: number): number {
		const out = this.at('scalar')
		this.view().setInt32(out, 0, true)
		check(this.exports.ghostty_render_state_get(this.renderState, data, out), 'render_state_get')
		return this.view().getInt32(out, true)
	}

	private readColors(): FrameColors {
		const ptr = this.colorsBuffer
		this.view().setUint32(ptr, SIZEOF_RENDER_STATE_COLORS, true)
		check(this.exports.ghostty_render_state_get(this.renderState, RS_COLORS, ptr), 'render_state colors')
		const palette: Rgb[] = []
		for (let index = 0; index < 256; index++) palette.push(this.readRgb(ptr + 14 + index * 3))
		return {
			background: this.readRgb(ptr + 4),
			foreground: this.readRgb(ptr + 7),
			cursor: this.view().getUint8(ptr + 13) ? this.readRgb(ptr + 10) : null,
			palette,
		}
	}

	private readCursor(): FrameCursor | null {
		const ptr = this.at('cursor')
		this.view().setUint32(ptr, SIZEOF_RENDER_STATE_CURSOR, true)
		check(this.exports.ghostty_render_state_get(this.renderState, RS_CURSOR, ptr), 'render_state cursor')
		const view = this.view()
		const inViewport = view.getUint8(ptr + 4) !== 0
		const visible = view.getUint8(ptr + 11) !== 0
		if (!inViewport || !visible) return null
		return {
			x: view.getUint16(ptr + 6, true),
			y: view.getUint16(ptr + 8, true),
			wideTail: view.getUint8(ptr + 10) !== 0,
			blinking: view.getUint8(ptr + 12) !== 0,
			style: CURSOR_STYLES[view.getInt32(ptr + 16, true)] ?? 'block',
		}
	}

	/** The current cell's grapheme cluster as text. */
	private cellText(): string {
		const buffer = this.at('buffer')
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

	private cellColor(data: number): Rgb | null {
		const out = this.at('rgb')
		return this.exports.ghostty_render_state_row_cells_get(this.rowCells, data, out) === SUCCESS
			? this.readRgb(out)
			: null
	}

	private cellWide(): number {
		const raw = this.at('raw')
		if (this.exports.ghostty_render_state_row_cells_get(this.rowCells, CELL_RAW, raw) !== SUCCESS) return 0
		const cell = this.view().getBigUint64(raw, true)
		const out = this.at('cellOut')
		this.view().setInt32(out, 0, true)
		if (this.exports.ghostty_cell_get(cell, CELL_DATA_WIDE, out) !== SUCCESS) return 0
		return this.view().getInt32(out, true)
	}

	/** A style colour (GhosttyStyleColor at `ptr`) as RGB, resolving palette indices. */
	private styleColor(ptr: Ptr, palette: readonly Rgb[]): Rgb | null {
		const view = this.view()
		const tag = view.getUint8(ptr)
		if (tag === 1) return palette[view.getUint8(ptr + 1)] ?? null
		if (tag === 2) return this.readRgb(ptr + 1)
		return null
	}

	private readCell(selected: boolean): FrameCell {
		const { exports } = this
		const text = this.cellText()
		const bg = this.cellColor(CELL_BG_COLOR)
		const flagOut = this.at('scalar')
		this.view().setUint8(flagOut, 0)
		exports.ghostty_render_state_row_cells_get(this.rowCells, CELL_HAS_STYLING, flagOut)
		const styled = this.view().getUint8(flagOut) !== 0
		// Spacer tails carry no text, so telling them from empty cells needs the raw cell.
		const wide = this.cellWide()
		if (!text && !styled && bg === null && wide === WIDE.narrow) return selected ? BLANK_SELECTED : BLANK
		let fg: Rgb | null = null
		let flags = 0
		let underline: Rgb | null = null
		if (styled) {
			fg = this.cellColor(CELL_FG_COLOR)
			const style = this.at('style')
			if (exports.ghostty_render_state_row_cells_get(this.rowCells, CELL_STYLE, style) === SUCCESS) {
				flags = this.view().getUint16(style + 12, true)
				underline = this.styleColor(style + 8, this.colors.palette)
			}
		}
		return { text, wide, fg, bg, flags, underline, selected }
	}

	private rowSelection(): { start: number; end: number } | null {
		const ptr = this.at('rowSelection')
		this.view().setUint32(ptr, SIZEOF_ROW_SELECTION, true)
		if (this.exports.ghostty_render_state_row_get(this.rowIterator, ROW_SELECTION, ptr) !== SUCCESS) return null
		const view = this.view()
		return { start: view.getUint16(ptr + 4, true), end: view.getUint16(ptr + 6, true) }
	}

	private rowCellsOf(read: (selected: boolean) => FrameCell | string): Array<FrameCell | string> {
		const selection = this.rowSelection()
		const box = this.at('box')
		this.view().setUint32(box, this.rowCells, true)
		check(this.exports.ghostty_render_state_row_get(this.rowIterator, ROW_CELLS, box), 'row_get cells')
		const cells: Array<FrameCell | string> = []
		let x = 0
		while (this.exports.ghostty_render_state_row_cells_next(this.rowCells)) {
			cells.push(read(selection !== null && x >= selection.start && x <= selection.end))
			x++
		}
		return cells
	}

	private prepareRows(): void {
		const box = this.at('box')
		this.view().setUint32(box, this.rowIterator, true)
		check(this.exports.ghostty_render_state_get(this.renderState, RS_ROW_ITERATOR, box), 'row iterator')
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
			this.colors = this.readColors()
			this.prepareRows()
			const outY = this.at('size')
			while (this.exports.ghostty_render_state_row_iterator_next_dirty(this.rowIterator, outY)) {
				const y = this.view().getUint16(outY, true)
				changed.push({ y, cells: this.rowCellsOf((selected) => this.readCell(selected)) as FrameCell[] })
			}
		}
		const cursor = this.readCursor()
		check(this.exports.ghostty_render_state_clean(this.renderState), 'render_state_clean')
		return { cols, rows, dirty, changed, cursor, colors: this.colors }
	}

	/** The viewport as plain text, one line per row with trailing blanks trimmed. */
	text(): string {
		check(this.exports.ghostty_render_state_update(this.renderState, this.handle), 'render_state_update')
		this.prepareRows()
		const lines: string[] = []
		while (this.exports.ghostty_render_state_row_iterator_next(this.rowIterator))
			lines.push(
				(this.rowCellsOf(() => this.cellText()) as string[])
					.map((cell) => cell || ' ')
					.join('')
					.trimEnd(),
			)
		return lines.join('\n')
	}

	private getU16(data: number): number {
		const out = this.at('scalar')
		this.view().setUint32(out, 0, true)
		check(this.exports.ghostty_terminal_get(this.handle, data, out), 'terminal_get')
		return this.view().getUint16(out, true)
	}

	private getBool(data: number): boolean {
		const out = this.at('scalar')
		this.view().setUint32(out, 0, true)
		return this.exports.ghostty_terminal_get(this.handle, data, out) === SUCCESS && this.view().getUint8(out) !== 0
	}

	/** Whether a DEC private mode (or an ANSI mode with `ansi`) is set. */
	mode(value: number, ansi = false): boolean {
		if (this.disposed) return false
		const ptr = this.at('mode')
		const view = this.view()
		view.setUint16(ptr, (value & 0x7fff) | (ansi ? 0x8000 : 0), true)
		view.setUint8(ptr + 2, 0)
		return (
			this.exports.ghostty_terminal_get(this.handle, TD_MODE, ptr) === SUCCESS &&
			this.view().getUint8(ptr + 2) !== 0
		)
	}

	/** Which screen is showing; full-screen programs switch to the alternate one. */
	get activeScreen(): 'primary' | 'alternate' {
		const out = this.at('scalar')
		this.view().setInt32(out, 0, true)
		this.exports.ghostty_terminal_get(this.handle, TD_ACTIVE_SCREEN, out)
		return this.view().getInt32(out, true) === 1 ? 'alternate' : 'primary'
	}

	/** Whether the program asked for mouse reports. */
	get mouseTracking(): boolean {
		return !this.disposed && this.getBool(TD_MOUSE_TRACKING)
	}

	/** Whether the viewport follows the live screen rather than showing scrollback. */
	get viewportAtBottom(): boolean {
		return this.disposed || this.getBool(TD_VIEWPORT_ACTIVE)
	}

	scrollbar(): Scrollbar {
		const ptr = this.at('scrollbar')
		check(this.exports.ghostty_terminal_get(this.handle, TD_SCROLLBAR, ptr), 'get scrollbar')
		const view = this.view()
		return {
			total: Number(view.getBigUint64(ptr, true)),
			offset: Number(view.getBigUint64(ptr + 8, true)),
			len: Number(view.getBigUint64(ptr + 16, true)),
		}
	}

	/** Move the viewport through scrollback: by `delta` rows (negative is up), or to either end. */
	scrollViewport(to: 'top' | 'bottom' | { readonly delta: number }): void {
		if (this.disposed) return
		const ptr = this.at('scroll')
		const view = this.view()
		const tag = to === 'top' ? SCROLL_TOP : to === 'bottom' ? SCROLL_BOTTOM : SCROLL_DELTA
		view.setInt32(ptr, tag, true)
		view.setBigUint64(ptr + 8, 0n, true)
		view.setBigUint64(ptr + 16, 0n, true)
		if (typeof to === 'object') view.setInt32(ptr + 8, Math.trunc(to.delta), true)
		check(this.exports.ghostty_terminal_scroll_viewport(this.handle, ptr), 'scroll_viewport')
	}

	/** A viewport cell in screen coordinates, which stay put while the viewport scrolls. */
	viewportToScreen(x: number, y: number): ScreenPoint {
		return { x, y: this.scrollbar().offset + y }
	}

	/** Resolve a screen point to a grid reference written at `out`; false when it is out of bounds. */
	private gridRef(point: ScreenPoint, out: Ptr): boolean {
		const ptr = this.at('point')
		const view = this.view()
		view.setInt32(ptr, POINT_SCREEN, true)
		view.setBigUint64(ptr + 8, 0n, true)
		view.setBigUint64(ptr + 16, 0n, true)
		view.setUint16(ptr + 8, Math.max(0, point.x), true)
		view.setUint32(ptr + 12, Math.max(0, point.y), true)
		return this.exports.ghostty_terminal_grid_ref(this.handle, ptr, out) === SUCCESS
	}

	private installSelection(ptr: Ptr): void {
		check(this.exports.ghostty_terminal_set(this.handle, OPT_SELECTION, ptr), 'set selection')
	}

	/** Select every cell from `anchor` to `head`, both included, in reading order. */
	selectRange(anchor: ScreenPoint, head: ScreenPoint): boolean {
		if (this.disposed) return false
		const selection = this.at('selection')
		if (!this.gridRef(anchor, selection) || !this.gridRef(head, selection + 8)) return false
		this.view().setUint8(selection + 16, 0)
		this.installSelection(selection)
		return true
	}

	/** Select the word under `point`, as a double-click does. */
	selectWord(point: ScreenPoint): boolean {
		if (this.disposed) return false
		const options = this.at('options')
		const view = this.view()
		view.setUint32(options, SIZEOF_SELECT_WORD_OPTIONS, true)
		view.setUint32(options + 12, 0, true)
		view.setUint32(options + 16, 0, true)
		if (!this.gridRef(point, options + 4)) return false
		const selection = this.at('selection')
		if (this.exports.ghostty_terminal_select_word(this.handle, options, selection) !== SUCCESS) return false
		this.installSelection(selection)
		return true
	}

	/** Select the line under `point`, as a triple-click does. */
	selectLine(point: ScreenPoint): boolean {
		if (this.disposed) return false
		const options = this.at('options')
		const view = this.view()
		view.setUint32(options, SIZEOF_SELECT_LINE_OPTIONS, true)
		view.setUint32(options + 12, 0, true)
		view.setUint32(options + 16, 0, true)
		view.setUint8(options + 20, 0)
		if (!this.gridRef(point, options + 4)) return false
		const selection = this.at('selection')
		if (this.exports.ghostty_terminal_select_line(this.handle, options, selection) !== SUCCESS) return false
		this.installSelection(selection)
		return true
	}

	clearSelection(): void {
		if (!this.disposed) this.exports.ghostty_terminal_set(this.handle, OPT_SELECTION, 0)
	}

	hasSelection(): boolean {
		return (
			!this.disposed &&
			this.exports.ghostty_terminal_get(this.handle, TD_SELECTION, this.at('selection')) === SUCCESS
		)
	}

	/** The selected text as Ghostty copies it: wrapped lines joined, trailing blanks trimmed. */
	selectionText(): string {
		if (this.disposed) return ''
		const { exports } = this
		const selection = this.at('selection')
		if (exports.ghostty_terminal_get(this.handle, TD_SELECTION, selection) !== SUCCESS) return ''
		check(exports.ghostty_formatter_set(this.formatter, FORMAT_SELECTION, selection), 'formatter selection')
		try {
			const bytes = this.encodeInto(
				(buf, len, written) => exports.ghostty_formatter_format_buf(this.formatter, buf, len, written),
				'formatter_format',
				256,
			)
			return decoder.decode(bytes)
		} finally {
			exports.ghostty_formatter_set(this.formatter, FORMAT_SELECTION, 0)
		}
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
		const string = this.at('buffer')
		const view = this.view()
		view.setUint32(string, textPtr, true)
		view.setUint32(string + 4, text.length, true)
		try {
			exports.ghostty_key_event_set_utf8(event, string)
			return this.encodeInto(
				(buf, len, written) => exports.ghostty_key_encoder_encode(this.keyEncoder, event, buf, len, written),
				'key_encoder_encode',
				32,
			)
		} finally {
			// The event borrows the text: clear it before the text is freed.
			this.view().setUint32(string, 0, true)
			this.view().setUint32(string + 4, 0, true)
			exports.ghostty_key_event_set_utf8(event, string)
			if (textPtr) exports.ghostty_wasm_free(textPtr, text.length)
		}
	}

	/**
	 * The report a mouse event sends under the program's tracking mode and format; empty when the
	 * mode doesn't report it (motion without a button in normal tracking, for one).
	 */
	encodeMouse(input: MouseInput, geometry: MouseGeometry): Uint8Array {
		if (this.disposed) return new Uint8Array()
		const { exports } = this
		const cols = this.getU16(TD_COLS)
		const rows = this.getU16(TD_ROWS)
		const cellWidth = Math.max(1, Math.round(geometry.cellWidth))
		const cellHeight = Math.max(1, Math.round(geometry.cellHeight))
		const size = this.at('mouseSize')
		const view = this.view()
		view.setUint32(size, SIZEOF_MOUSE_ENCODER_SIZE, true)
		view.setUint32(size + 4, cols * cellWidth, true)
		view.setUint32(size + 8, rows * cellHeight, true)
		view.setUint32(size + 12, cellWidth, true)
		view.setUint32(size + 16, cellHeight, true)
		for (let offset = 20; offset < SIZEOF_MOUSE_ENCODER_SIZE; offset += 4) view.setUint32(size + offset, 0, true)
		check(exports.ghostty_mouse_encoder_set_from_terminal(this.mouseEncoder, this.handle), 'mouse from terminal')
		check(exports.ghostty_mouse_encoder_set(this.mouseEncoder, MOUSE_OPT_SIZE, size), 'mouse size')
		const pressed = this.at('scalar')
		this.view().setUint8(pressed, input.anyButtonPressed ? 1 : 0)
		exports.ghostty_mouse_encoder_set(this.mouseEncoder, MOUSE_OPT_ANY_BUTTON_PRESSED, pressed)
		const event = this.mouseEvent
		exports.ghostty_mouse_event_set_action(event, input.action)
		if (input.button === null) exports.ghostty_mouse_event_clear_button(event)
		else exports.ghostty_mouse_event_set_button(event, input.button)
		exports.ghostty_mouse_event_set_mods(event, input.mods)
		const position = this.at('position')
		this.view().setFloat32(position, Math.max(0, input.x), true)
		this.view().setFloat32(position + 4, Math.max(0, input.y), true)
		exports.ghostty_mouse_event_set_position(event, position)
		return this.encodeInto(
			(buf, len, written) => exports.ghostty_mouse_encoder_encode(this.mouseEncoder, event, buf, len, written),
			'mouse_encoder_encode',
			128,
		)
	}

	/** Focus in/out reports, only while the program asked for them (mode 1004). */
	encodeFocus(focused: boolean): Uint8Array {
		if (this.disposed || !this.mode(MODE.focusEvents)) return new Uint8Array()
		return this.encodeInto(
			(buf, len, written) => this.exports.ghostty_focus_encode(focused ? 0 : 1, buf, len, written),
			'focus_encode',
			16,
		)
	}

	/**
	 * Pasted text as the shell should receive it: control bytes that could break out of the paste
	 * replaced, framed in bracketed-paste markers when the program enabled mode 2004, otherwise with
	 * line breaks sent as carriage returns.
	 */
	encodePaste(text: string): Uint8Array {
		if (this.disposed || !text) return new Uint8Array()
		const data = encoder.encode(text.replace(/\r\n/g, '\n'))
		const bracketed = this.mode(MODE.bracketedPaste)
		const ptr = this.copyIn(data)
		try {
			return this.encodeInto(
				(buf, len, written) =>
					this.exports.ghostty_paste_encode(ptr, data.length, bracketed ? 1 : 0, buf, len, written),
				'paste_encode',
				data.length + 16,
			)
		} finally {
			this.exports.ghostty_wasm_free(ptr, data.length)
		}
	}

	dispose(): void {
		if (this.disposed) return
		this.disposed = true
		this.onDispose?.()
		this.onPtyWrite = null
		const { exports } = this
		exports.ghostty_formatter_free(this.formatter)
		exports.ghostty_mouse_event_free(this.mouseEvent)
		exports.ghostty_mouse_encoder_free(this.mouseEncoder)
		exports.ghostty_key_event_free(this.keyEvent)
		exports.ghostty_key_encoder_free(this.keyEncoder)
		exports.ghostty_render_state_row_cells_free(this.rowCells)
		exports.ghostty_render_state_row_iterator_free(this.rowIterator)
		exports.ghostty_render_state_free(this.renderState)
		exports.ghostty_terminal_free(this.handle)
		exports.ghostty_wasm_free(this.textBuffer, this.textCapacity)
		exports.ghostty_wasm_free(this.colorsBuffer, SIZEOF_RENDER_STATE_COLORS)
		exports.ghostty_wasm_free(this.scratch, S.end)
		exports.ghostty_wasm_free_opaque(this.slot)
	}
}
