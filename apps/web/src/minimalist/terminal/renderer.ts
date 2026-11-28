import type { Frame } from './ghostty'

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

/**
 * Paints a terminal frame onto a canvas: one monospace glyph per cell and a block cursor. This first
 * cut is monochrome, in the element's own text and background colours; styles and the ANSI palette
 * come later.
 */
export class CanvasRenderer {
	private readonly context: CanvasRenderingContext2D
	private metrics: CellMetrics = { width: 8, height: 17, baseline: 13 }
	private font = ''
	private cols = 0
	private rows = 0
	/** Every row's cells, so a partial frame can repaint a row the cursor left. */
	private grid: string[][] = []
	private cursor: { x: number; y: number } | null = null

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly options: RendererOptions = DEFAULT_RENDERER_OPTIONS,
	) {
		const context = canvas.getContext('2d', { alpha: true })
		if (!context) throw new Error('Canvas 2D is not available')
		this.context = context
		this.measure()
	}

	get cell(): CellMetrics {
		return this.metrics
	}

	/** Re-read the font from CSS and measure a cell. Call again once web fonts have loaded. */
	measure(): CellMetrics {
		const style = getComputedStyle(this.canvas)
		// styles.css gives the canvas `font-family: var(--mono)`.
		const family = style.fontFamily || 'ui-monospace, monospace'
		this.font = `${this.options.fontSize}px ${family}`
		this.context.font = this.font
		const glyph = this.context.measureText('M')
		const width = glyph.width || this.options.fontSize * 0.6
		const height = Math.ceil(this.options.fontSize * this.options.lineHeight)
		const ascent = glyph.fontBoundingBoxAscent || this.options.fontSize * 0.8
		const descent = glyph.fontBoundingBoxDescent || this.options.fontSize * 0.2
		this.metrics = { width, height, baseline: Math.round((height - (ascent + descent)) / 2 + ascent) }
		return this.metrics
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
	}

	render(frame: Frame): void {
		if (frame.cols !== this.cols || frame.rows !== this.rows) this.resize(frame.cols, frame.rows)
		const repaint = new Set<number>()
		for (const row of frame.changed) {
			this.grid[row.y] = [...row.cells]
			repaint.add(row.y)
		}
		const cursorMoved = frame.cursor?.x !== this.cursor?.x || frame.cursor?.y !== this.cursor?.y
		if (cursorMoved && this.cursor) repaint.add(this.cursor.y)
		if (frame.cursor) repaint.add(frame.cursor.y)
		this.cursor = frame.cursor ? { ...frame.cursor } : null
		if (frame.dirty === 'full') for (let y = 0; y < this.rows; y++) repaint.add(y)
		if (repaint.size === 0) return

		const style = getComputedStyle(this.canvas)
		const foreground = style.color || '#000'
		const background =
			opaque(style.backgroundColor) ??
			opaque(getComputedStyle(this.canvas.parentElement ?? this.canvas).backgroundColor) ??
			'#fff'
		const { width, height, baseline } = this.metrics
		const context = this.context
		context.font = this.font
		context.textBaseline = 'alphabetic'
		for (const y of repaint) {
			if (y < 0 || y >= this.rows) continue
			context.clearRect(0, y * height, this.cols * width, height)
			const cells = this.grid[y] ?? []
			for (let x = 0; x < this.cols; x++) {
				const text = cells[x]
				const isCursor = this.cursor?.x === x && this.cursor.y === y
				if (isCursor) {
					context.fillStyle = foreground
					context.fillRect(x * width, y * height, width, height)
				}
				if (!text || text === ' ') continue
				context.fillStyle = isCursor ? background : foreground
				context.fillText(text, x * width, y * height + baseline)
			}
		}
	}
}

function opaque(color: string): string | null {
	if (!color || color === 'transparent' || /rgba\(.*,\s*0\)$/.test(color)) return null
	return color
}
