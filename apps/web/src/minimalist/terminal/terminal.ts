import { observeFit, type TerminalSize } from './fit'
import { Ghostty, type GhosttyTerminal } from './ghostty'
import wasmUrl from './ghostty-vt.wasm?url'
import { attachInput } from './input-handler'
import { attachMouse, ghosttyMouseTarget, type GridGeometry, locateCell } from './mouse'
import { CanvasRenderer, readTerminalTheme } from './renderer'
import { attachSelection, ghosttySelectionTarget } from './selection'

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

/** ESC c: reset to initial state. */
const FULL_RESET = new Uint8Array([0x1b, 0x63])

/** Scrollback kept per terminal; libghostty keeps it in pages of about 400 KB. */
const SCROLLBACK_BYTES = 4 * 1024 * 1024

/**
 * The terminal the task pane shows: libghostty-vt for the VT state, a canvas renderer, a hidden
 * textarea for keys, paste and IME, mouse reporting and selection, and a fit observer. Ported in
 * shape from coder/ghostty-web's Terminal (MIT).
 *
 * `onData` delivers the bytes to send to the PTY: keystrokes, pastes, mouse reports and the replies
 * the terminal owes the program (device attributes, cursor position). `onResize` delivers the size.
 */
export class Terminal {
	private readonly vt: GhosttyTerminal
	private renderer: CanvasRenderer | null = null
	private canvas: HTMLCanvasElement | null = null
	private textarea: HTMLTextAreaElement | null = null
	private host: HTMLElement | null = null
	private frameRequest = 0
	private composing = false
	private readonly cleanups: Array<() => void> = []
	private readonly dataListeners = new Set<Listener<Uint8Array>>()
	private readonly resizeListeners = new Set<Listener<TerminalSize>>()
	private size: TerminalSize = { cols: 80, rows: 24 }

	private constructor(ghostty: Ghostty) {
		this.vt = ghostty.createTerminal(this.size.cols, this.size.rows, { scrollbackBytes: SCROLLBACK_BYTES })
		// Replies go straight back to the program; they are not the user typing.
		this.vt.onPtyWrite = (bytes) => this.emit(bytes)
	}

	/** A terminal on the page's shared module, or on `ghostty` when given (tests load it from disk). */
	static async create(ghostty?: Ghostty): Promise<Terminal> {
		return new Terminal(ghostty ?? (await loadGhostty()))
	}

	get cols(): number {
		return this.size.cols
	}

	get rows(): number {
		return this.size.rows
	}

	private geometry(): GridGeometry {
		const cell = this.renderer?.cell ?? { width: 8, height: 17 }
		return { cellWidth: cell.width, cellHeight: cell.height, cols: this.size.cols, rows: this.size.rows }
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
		this.canvas = canvas
		this.textarea = textarea
		const renderer = new CanvasRenderer(canvas)
		this.renderer = renderer
		this.applyTheme()

		this.cleanups.push(
			attachInput(textarea, {
				encodeKey: (input) => this.vt.encodeKey(input),
				encodePaste: (text) => this.vt.encodePaste(text),
				send: (bytes) => this.input(bytes),
				copySelection: () => this.copySelection(),
				selectionText: () => this.selectionText(),
				onComposition: (composing) => {
					this.composing = composing
					textarea.classList.toggle('composing', composing)
				},
			}),
		)
		const onFocus = () => this.focusChanged(true)
		const onBlur = () => this.focusChanged(false)
		textarea.addEventListener('focus', onFocus)
		textarea.addEventListener('blur', onBlur)
		this.cleanups.push(() => {
			textarea.removeEventListener('focus', onFocus)
			textarea.removeEventListener('blur', onBlur)
		})

		// Keep focus on the textarea: a click on the canvas would otherwise move it to the page. This
		// runs before the mouse and selection handlers, which may stop the event.
		const focus = (event: MouseEvent) => {
			event.preventDefault()
			this.focus()
		}
		parent.addEventListener('mousedown', focus)
		this.cleanups.push(() => parent.removeEventListener('mousedown', focus))
		const locate = (clientX: number, clientY: number) => locateCell(canvas, clientX, clientY, this.geometry())
		this.cleanups.push(
			attachMouse(
				parent,
				ghosttyMouseTarget(this.vt, {
					geometry: () => this.geometry(),
					locate,
					send: (bytes) => this.emit(bytes),
					scrolled: () => this.scheduleRender(),
				}),
			),
			attachSelection(parent, ghosttySelectionTarget(this.vt, { locate, changed: () => this.scheduleRender() })),
		)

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
		this.watchTheme(parent)
		this.renderer.resize(this.size.cols, this.size.rows)
		this.scheduleRender()
	}

	/** Re-read the palette when the app switches between light and dark. */
	private watchTheme(parent: HTMLElement): void {
		const observer = new MutationObserver(() => this.applyTheme())
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] })
		const scope = parent.closest('.minimalist-ui')
		if (scope) observer.observe(scope, { attributes: true, attributeFilter: ['class'] })
		const media = window.matchMedia?.('(prefers-color-scheme: dark)')
		const onScheme = () => this.applyTheme()
		media?.addEventListener('change', onScheme)
		this.cleanups.push(() => {
			observer.disconnect()
			media?.removeEventListener('change', onScheme)
		})
	}

	private applyTheme(): void {
		if (!this.canvas || !this.renderer) return
		const theme = readTerminalTheme(this.canvas)
		this.vt.setColors(theme)
		this.renderer.setTheme(theme)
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

	private focusChanged(focused: boolean): void {
		this.renderer?.setFocused(focused)
		const report = this.vt.encodeFocus(focused)
		if (report.length > 0) this.emit(report)
	}

	private emit(bytes: Uint8Array): void {
		for (const listener of this.dataListeners) listener(bytes)
	}

	/** What the user typed or pasted: it brings the live screen back and drops the selection. */
	private input(bytes: Uint8Array): void {
		let moved = false
		if (!this.vt.viewportAtBottom) {
			this.vt.scrollViewport('bottom')
			moved = true
		}
		if (this.vt.hasSelection()) {
			this.vt.clearSelection()
			moved = true
		}
		if (moved) this.scheduleRender()
		this.emit(bytes)
	}

	/** Output from the PTY. */
	write(bytes: Uint8Array): void {
		this.vt.write(bytes)
		this.scheduleRender()
	}

	/**
	 * Start over with a blank screen, no scrollback and default modes (a full reset, RIS), as for a
	 * new shell, or before a reattached shell's recent output is replayed.
	 */
	reset(): void {
		this.vt.clearSelection()
		this.write(FULL_RESET)
	}

	private scheduleRender(): void {
		if (this.frameRequest || !this.renderer) return
		this.frameRequest = requestAnimationFrame(() => {
			this.frameRequest = 0
			if (!this.renderer) return
			const frame = this.vt.frame()
			this.renderer.render(frame)
			if (frame.cursor) this.placeInput(frame.cursor.x, frame.cursor.y)
		})
	}

	/** Keep the textarea on the cursor, so IME candidates and the composition show where you type. */
	private placeInput(col: number, row: number): void {
		const textarea = this.textarea
		const canvas = this.canvas
		if (!textarea || !canvas || !this.renderer) return
		const { width, height } = this.renderer.cell
		textarea.style.left = `${canvas.offsetLeft + col * width}px`
		textarea.style.top = `${canvas.offsetTop + row * height}px`
		textarea.style.height = `${height}px`
		if (!this.composing) textarea.style.width = ''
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

	/** The selected text, '' when nothing is selected. */
	selectionText(): string {
		return this.vt.selectionText()
	}

	/** Copy the selection to the clipboard; false when nothing is selected. */
	copySelection(): boolean {
		const text = this.selectionText()
		if (!text) return false
		void navigator.clipboard?.writeText(text).catch(() => undefined)
		return true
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
		this.canvas = null
		this.textarea = null
		this.vt.dispose()
	}
}
