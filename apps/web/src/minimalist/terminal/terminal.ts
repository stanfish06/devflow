import { observeFit, type TerminalSize } from './fit'
import { Ghostty, type GhosttyTerminal } from './ghostty'
import wasmUrl from './ghostty-vt.wasm?url'
import { attachInput } from './input-handler'
import { CanvasRenderer } from './renderer'

let module: Promise<Ghostty> | null = null

/** The libghostty-vt module, fetched and instantiated once per page. */
export function loadGhostty(): Promise<Ghostty> {
	module ??= fetch(wasmUrl)
		.then((response) => {
			if (!response.ok) throw new Error(`Could not load the terminal engine (${response.status})`)
			return response.arrayBuffer()
		})
		.then((bytes) => Ghostty.load(bytes))
		.catch((error: unknown) => {
			module = null
			throw error
		})
	return module
}

type Listener<A> = (value: A) => void

/**
 * The terminal the task pane shows: libghostty-vt for the VT state, a canvas renderer, a hidden
 * textarea for input, and a fit observer. Ported in shape from coder/ghostty-web's Terminal (MIT).
 *
 * `onData` delivers the bytes to send to the PTY; `onResize` the size to tell it.
 */
export class Terminal {
	private readonly vt: GhosttyTerminal
	private renderer: CanvasRenderer | null = null
	private textarea: HTMLTextAreaElement | null = null
	private host: HTMLElement | null = null
	private frameRequest = 0
	private readonly cleanups: Array<() => void> = []
	private readonly dataListeners = new Set<Listener<Uint8Array>>()
	private readonly resizeListeners = new Set<Listener<TerminalSize>>()
	private size: TerminalSize = { cols: 80, rows: 24 }

	private constructor(ghostty: Ghostty) {
		this.vt = ghostty.createTerminal(this.size.cols, this.size.rows)
	}

	static async create(): Promise<Terminal> {
		return new Terminal(await loadGhostty())
	}

	get cols(): number {
		return this.size.cols
	}

	get rows(): number {
		return this.size.rows
	}

	/** Mount into `parent`, which decides the terminal's size. */
	open(parent: HTMLElement): void {
		if (this.host) throw new Error('Terminal is already open')
		this.host = parent
		const canvas = document.createElement('canvas')
		canvas.className = 'term-canvas'
		canvas.setAttribute('aria-hidden', 'true')
		const textarea = document.createElement('textarea')
		textarea.className = 'term-input'
		textarea.setAttribute('aria-label', 'Terminal input')
		textarea.setAttribute('autocapitalize', 'off')
		textarea.setAttribute('autocomplete', 'off')
		textarea.setAttribute('autocorrect', 'off')
		textarea.spellcheck = false
		parent.append(canvas, textarea)
		this.textarea = textarea
		const renderer = new CanvasRenderer(canvas)
		this.renderer = renderer

		this.cleanups.push(
			attachInput(textarea, {
				encodeKey: (input) => this.vt.encodeKey(input),
				send: (bytes) => this.emit(bytes),
			}),
		)
		// Keep focus on the textarea: a click on the canvas would otherwise move it to the page.
		const focus = (event: MouseEvent) => {
			event.preventDefault()
			this.focus()
		}
		parent.addEventListener('mousedown', focus)
		this.cleanups.push(() => parent.removeEventListener('mousedown', focus))

		const fit = observeFit(
			parent,
			() => renderer.cell,
			(size) => this.applySize(size),
		)
		this.cleanups.push(() => fit.disconnect())
		// Cell metrics depend on the web font; measure again once it has loaded.
		void document.fonts?.ready.then(() => {
			if (!this.renderer) return
			this.renderer.measure()
			this.renderer.resize(this.size.cols, this.size.rows)
			fit.refit()
			this.scheduleRender()
		})
		this.renderer.resize(this.size.cols, this.size.rows)
		this.scheduleRender()
	}

	private applySize(size: TerminalSize): void {
		this.size = size
		const cell = this.renderer?.cell
		this.vt.resize(size.cols, size.rows, cell?.width ?? 8, cell?.height ?? 16)
		this.renderer?.resize(size.cols, size.rows)
		for (const listener of this.resizeListeners) listener(size)
		this.scheduleRender()
	}

	private emit(bytes: Uint8Array): void {
		for (const listener of this.dataListeners) listener(bytes)
	}

	/** Output from the PTY. */
	write(bytes: Uint8Array): void {
		this.vt.write(bytes)
		this.scheduleRender()
	}

	private scheduleRender(): void {
		if (this.frameRequest || !this.renderer) return
		this.frameRequest = requestAnimationFrame(() => {
			this.frameRequest = 0
			this.renderer?.render(this.vt.frame())
		})
	}

	onData(listener: Listener<Uint8Array>): () => void {
		this.dataListeners.add(listener)
		return () => this.dataListeners.delete(listener)
	}

	onResize(listener: Listener<TerminalSize>): () => void {
		this.resizeListeners.add(listener)
		return () => this.resizeListeners.delete(listener)
	}

	focus(): void {
		this.textarea?.focus({ preventScroll: true })
	}

	/** The visible screen as text (for tests and copy fallbacks). */
	text(): string {
		return this.vt.text()
	}

	dispose(): void {
		if (this.frameRequest) cancelAnimationFrame(this.frameRequest)
		this.frameRequest = 0
		for (const cleanup of this.cleanups.splice(0)) cleanup()
		this.dataListeners.clear()
		this.resizeListeners.clear()
		this.host?.replaceChildren()
		this.host = null
		this.renderer = null
		this.textarea = null
		this.vt.dispose()
	}
}
