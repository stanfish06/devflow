import {
	type Frame,
	type FrameCell,
	type FrameColors,
	type FrameCursor,
	type Rgb,
	STYLE,
	type TerminalColors,
	UNDERLINE,
	WIDE,
	xtermPalette,
} from './ghostty'

/**
 * The canvas renderer, ported in shape from coder/ghostty-web's lib/renderer.ts (MIT): it repaints
 * only the rows libghostty reports dirty, in the colours libghostty resolved, with the ANSI palette
 * taken from the app's `--terminal-*` tokens.
 */

/** A cell's size in CSS pixels. */
export interface CellMetrics {
	readonly width: number
	readonly height: number
	/** Distance from the top of a cell to the text baseline. */
	readonly baseline: number
}

export interface RendererOptions {
	readonly fontSize: number
	readonly lineHeight: number
}

export const DEFAULT_RENDERER_OPTIONS: RendererOptions = { fontSize: 12.5, lineHeight: 1.4 }

/** The app theme as the terminal uses it. */
export interface TerminalTheme extends TerminalColors {
	/** Painted over selected cells; may be translucent. */
	readonly selection: string
}

const FALLBACK_THEME: TerminalTheme = {
	foreground: 0x171717,
	background: 0xffffff,
	cursor: null,
	palette: xtermPalette(),
	selection: 'rgba(80, 150, 230, 0.3)',
}

let probe: CanvasRenderingContext2D | null | undefined

/**
 * Resolve any CSS colour the browser understands (hex, oklch, color-mix…) to RGB by painting one
 * pixel, so tokens defined in newer colour syntaxes still reach libghostty as plain RGB.
 */
function resolveRgb(color: string): Rgb | null {
	if (!color) return null
	if (probe === undefined) {
		const canvas = document.createElement('canvas')
		canvas.width = 1
		canvas.height = 1
		probe = canvas.getContext('2d', { willReadFrequently: true })
	}
	if (!probe) return null
	probe.clearRect(0, 0, 1, 1)
	probe.fillStyle = '#000'
	probe.fillStyle = color
	probe.fillRect(0, 0, 1, 1)
	const [r = 0, g = 0, b = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data
	if (a === 0) return null
	return (r << 16) | (g << 8) | b
}

/**
 * Read the terminal palette from the `--terminal-*` tokens in scope at `element`: the 16 ANSI colours,
 * the default foreground and background, and the selection tint. Entries 16–255 keep the xterm
 * cube and greys, as every terminal does.
 */
export function readTerminalTheme(element: Element): TerminalTheme {
	const style = getComputedStyle(element)
	const token = (name: string) => style.getPropertyValue(name).trim()
	const palette = xtermPalette()
	for (let index = 0; index < 16; index++) {
		const color = resolveRgb(token(`--terminal-color-${index}`))
		if (color !== null) palette[index] = color
	}
	return {
		foreground: resolveRgb(token('--terminal-fg')) ?? resolveRgb(style.color) ?? FALLBACK_THEME.foreground,
		background: resolveRgb(token('--terminal-bg')) ?? FALLBACK_THEME.background,
		cursor: null,
		palette,
		selection: token('--terminal-selection') || FALLBACK_THEME.selection,
	}
}

function css(color: Rgb): string {
	return `#${color.toString(16).padStart(6, '0')}`
}

const EMPTY_CELL: FrameCell = {
	text: '',
	wide: WIDE.narrow,
	fg: null,
	bg: null,
	flags: 0,
	underline: null,
	selected: false,
}

/**
 * Paints terminal frames onto a canvas: backgrounds, styled glyphs, underline kinds, strikethrough,
 * overline, selection and the cursor in its program-chosen shape.
 */
export class CanvasRenderer {
	private readonly context: CanvasRenderingContext2D
	private metrics: CellMetrics = { width: 8, height: 17, baseline: 13 }
	private family = 'ui-monospace, monospace'
	private cols = 0
	private rows = 0
	/** Every row's cells, so a partial frame can repaint a row the cursor left. */
	private grid: FrameCell[][] = []
	private cursor: FrameCursor | null = null
	private colors: FrameColors | null = null
	private theme: TerminalTheme = FALLBACK_THEME
	private focused = false
	private fullRepaint = true

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly options: RendererOptions = DEFAULT_RENDERER_OPTIONS,
	) {
		const context = canvas.getContext('2d', { alpha: false })
		if (!context) throw new Error('Canvas 2D is not available')
		this.context = context
		this.measure()
	}

	get cell(): CellMetrics {
		return this.metrics
	}

	/** Re-read the font from CSS and measure a cell. Call again once web fonts have loaded. */
	measure(): CellMetrics {
		// styles.css gives the canvas `font-family: var(--mono)`.
		this.family = getComputedStyle(this.canvas).fontFamily || 'ui-monospace, monospace'
		this.context.font = this.font(0)
		const glyph = this.context.measureText('M')
		const width = glyph.width || this.options.fontSize * 0.6
		const height = Math.ceil(this.options.fontSize * this.options.lineHeight)
		const ascent = glyph.fontBoundingBoxAscent || this.options.fontSize * 0.8
		const descent = glyph.fontBoundingBoxDescent || this.options.fontSize * 0.2
		this.metrics = { width, height, baseline: Math.round((height - (ascent + descent)) / 2 + ascent) }
		this.fullRepaint = true
		return this.metrics
	}

	private font(flags: number): string {
		const italic = flags & STYLE.italic ? 'italic ' : ''
		const bold = flags & STYLE.bold ? 'bold ' : ''
		return `${italic}${bold}${this.options.fontSize}px ${this.family}`
	}

	/** Use a new theme; the next frame repaints everything. */
	setTheme(theme: TerminalTheme): void {
		this.theme = theme
		this.fullRepaint = true
	}

	/** An unfocused terminal draws a hollow cursor. */
	setFocused(focused: boolean): void {
		if (this.focused === focused) return
		this.focused = focused
		if (this.cursor) this.paintRows(new Set([this.cursor.y]))
	}

	/** Size the canvas for `cols` × `rows` cells at the device pixel ratio. */
	resize(cols: number, rows: number): void {
		const ratio = window.devicePixelRatio || 1
		this.cols = cols
		this.rows = rows
		this.canvas.style.width = `${cols * this.metrics.width}px`
		this.canvas.style.height = `${rows * this.metrics.height}px`
		this.canvas.width = Math.ceil(cols * this.metrics.width * ratio)
		this.canvas.height = Math.ceil(rows * this.metrics.height * ratio)
		this.context.setTransform(ratio, 0, 0, ratio, 0, 0)
		this.grid = Array.from({ length: rows }, (_, y) => this.grid[y]?.slice(0, cols) ?? [])
		this.fullRepaint = true
	}

	render(frame: Frame): void {
		if (frame.cols !== this.cols || frame.rows !== this.rows) this.resize(frame.cols, frame.rows)
		this.colors = frame.colors
		const repaint = new Set<number>()
		for (const row of frame.changed) {
			this.grid[row.y] = [...row.cells]
			repaint.add(row.y)
		}
		const previous = this.cursor
		const cursorChanged =
			frame.cursor?.x !== previous?.x ||
			frame.cursor?.y !== previous?.y ||
			frame.cursor?.style !== previous?.style
		if (cursorChanged && previous) repaint.add(previous.y)
		if (frame.cursor) repaint.add(frame.cursor.y)
		this.cursor = frame.cursor
		if (frame.dirty === 'full' || this.fullRepaint) for (let y = 0; y < this.rows; y++) repaint.add(y)
		this.fullRepaint = false
		this.paintRows(repaint)
	}

	private paintRows(rows: ReadonlySet<number>): void {
		if (rows.size === 0) return
		const colors = this.colors ?? this.theme
		for (const y of rows) if (y >= 0 && y < this.rows) this.paintRow(y, colors)
	}

	private paintRow(y: number, colors: FrameColors | TerminalTheme): void {
		const { width, height, baseline } = this.metrics
		const context = this.context
		const top = y * height
		const cells = this.grid[y] ?? []
		context.save()
		context.beginPath()
		context.rect(0, top, this.cols * width, height)
		context.clip()
		context.fillStyle = css(colors.background)
		context.fillRect(0, top, this.cols * width, height)

		// Backgrounds first, so a glyph that overhangs its cell isn't painted over by the next one.
		for (let x = 0; x < this.cols; x++) {
			const cell = cells[x] ?? EMPTY_CELL
			if (cell.wide === WIDE.spacerTail) continue
			const span = cell.wide === WIDE.wide ? 2 : 1
			const { background } = this.cellColors(cell, colors)
			if (background !== colors.background) {
				context.fillStyle = css(background)
				context.fillRect(x * width, top, span * width, height)
			}
			if (cell.selected) {
				context.fillStyle = this.theme.selection
				context.fillRect(x * width, top, span * width, height)
			}
		}

		const cursor = this.cursor?.y === y ? this.cursor : null
		const cursorX = cursor ? (cursor.wideTail ? cursor.x - 1 : cursor.x) : -1
		const cursorColor = colors.cursor ?? colors.foreground
		const solidCursor = cursor !== null && this.focused && cursor.style === 'block'
		if (solidCursor) {
			const span = cells[cursorX]?.wide === WIDE.wide ? 2 : 1
			context.fillStyle = css(cursorColor)
			context.fillRect(cursorX * width, top, span * width, height)
		}

		context.textBaseline = 'alphabetic'
		for (let x = 0; x < this.cols; x++) {
			const cell = cells[x] ?? EMPTY_CELL
			if (cell.wide === WIDE.spacerTail) continue
			const span = cell.wide === WIDE.wide ? 2 : 1
			let { foreground } = this.cellColors(cell, colors)
			if (solidCursor && x === cursorX) foreground = colors.background
			const left = x * width
			const faint = cell.flags & STYLE.faint
			context.globalAlpha = faint ? 0.5 : 1
			context.fillStyle = css(foreground)
			if (cell.text && cell.text !== ' ' && !(cell.flags & STYLE.invisible)) {
				context.font = this.font(cell.flags)
				context.fillText(cell.text, left, top + baseline)
			}
			this.paintDecorations(cell, left, top, span * width, foreground)
		}
		context.globalAlpha = 1

		if (cursor && !solidCursor) this.paintCursor(cursor, cursorX, top, cursorColor, cells[cursorX])
		context.restore()
	}

	/** Foreground and background after defaults and inverse video. */
	private cellColors(cell: FrameCell, colors: FrameColors | TerminalTheme): { foreground: Rgb; background: Rgb } {
		const foreground = cell.fg ?? colors.foreground
		const background = cell.bg ?? colors.background
		return cell.flags & STYLE.inverse
			? { foreground: background, background: foreground }
			: { foreground, background }
	}

	private paintDecorations(cell: FrameCell, left: number, top: number, span: number, foreground: Rgb): void {
		const kind = (cell.flags & STYLE.underlineMask) >> STYLE.underlineShift
		const strike = cell.flags & STYLE.strikethrough
		const overline = cell.flags & STYLE.overline
		if (!kind && !strike && !overline) return
		const { height, baseline } = this.metrics
		const context = this.context
		const thickness = Math.max(1, Math.round(this.options.fontSize / 14))
		if (strike) context.fillRect(left, top + Math.round(baseline * 0.65), span, thickness)
		if (overline) context.fillRect(left, top, span, thickness)
		if (!kind) return
		const y = Math.min(top + baseline + 2, top + height - thickness)
		context.save()
		if (cell.underline !== null) {
			context.fillStyle = css(cell.underline)
			context.strokeStyle = css(cell.underline)
		} else context.strokeStyle = css(foreground)
		context.lineWidth = thickness
		switch (kind) {
			case UNDERLINE.double:
				context.fillRect(left, y - thickness - 1, span, thickness)
				context.fillRect(left, y + 1, span, thickness)
				break
			case UNDERLINE.curly: {
				context.beginPath()
				const amplitude = 1.5
				for (let step = 0; step <= span; step += 1) {
					const wave = y + Math.sin((step / span) * Math.PI * 2) * amplitude
					if (step === 0) context.moveTo(left, wave)
					else context.lineTo(left + step, wave)
				}
				context.stroke()
				break
			}
			case UNDERLINE.dotted:
				for (let step = 0; step < span; step += thickness * 2)
					context.fillRect(left + step, y, thickness, thickness)
				break
			case UNDERLINE.dashed:
				for (let step = 0; step < span; step += 6)
					context.fillRect(left + step, y, Math.min(3, span - step), thickness)
				break
			default:
				context.fillRect(left, y, span, thickness)
		}
		context.restore()
	}

	private paintCursor(cursor: FrameCursor, x: number, top: number, color: Rgb, cell: FrameCell | undefined): void {
		const { width, height } = this.metrics
		const context = this.context
		const left = x * width
		const span = cell?.wide === WIDE.wide ? 2 * width : width
		context.fillStyle = css(color)
		context.strokeStyle = css(color)
		const style = this.focused ? cursor.style : 'block_hollow'
		switch (style) {
			case 'bar':
				context.fillRect(left, top, Math.max(1, Math.round(width / 6)), height)
				break
			case 'underline':
				context.fillRect(left, top + height - 2, span, 2)
				break
			default:
				context.lineWidth = 1
				context.strokeRect(left + 0.5, top + 0.5, span - 1, height - 1)
		}
	}
}
