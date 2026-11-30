import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ResizeHandle } from './ResizeHandle'

afterEach(() => {
	cleanup()
	localStorage.clear()
})

/** A handle on a pane whose height follows the variable, up to `shownMax` (the stylesheet's cap). */
function terminalPane(shownMax = Number.POSITIVE_INFINITY) {
	render(
		<div className="minimalist-ui">
			<section aria-label="Pane">
				<ResizeHandle pane="task-term" edge="top" />
			</section>
		</div>,
	)
	const handle = screen.getByRole('separator', { name: 'Resize terminal' })
	const pane = handle.parentElement!
	const root = handle.closest<HTMLElement>('.minimalist-ui')!
	vi.spyOn(pane, 'getBoundingClientRect').mockImplementation(() => {
		const set = Number.parseFloat(root.style.getPropertyValue('--task-term-h'))
		return { height: Math.min(Number.isNaN(set) ? 280 : set, shownMax), width: 800 } as DOMRect
	})
	return { handle, root }
}

describe('ResizeHandle', () => {
	it('grows a pane on its top edge with ArrowUp and shrinks it with ArrowDown', () => {
		const { handle, root } = terminalPane()
		expect(handle).toHaveClass('resize-handle', 'top')
		expect(handle).toHaveAttribute('aria-orientation', 'horizontal')
		fireEvent.keyDown(handle, { key: 'ArrowUp' })
		expect(root.style.getPropertyValue('--task-term-h')).toBe('296px')
		expect(localStorage.getItem('hl-min-width-task-term')).toBe('296')
		fireEvent.keyDown(handle, { key: 'ArrowDown' })
		fireEvent.keyDown(handle, { key: 'ArrowDown' })
		expect(root.style.getPropertyValue('--task-term-h')).toBe('264px')
		// Left and right mean nothing to a height.
		fireEvent.keyDown(handle, { key: 'ArrowLeft' })
		fireEvent.keyDown(handle, { key: 'ArrowRight' })
		expect(root.style.getPropertyValue('--task-term-h')).toBe('264px')
	})

	it('stops at the pane limits and at the height the stylesheet lets it show', () => {
		const { handle, root } = terminalPane(300)
		fireEvent.keyDown(handle, { key: 'ArrowUp' })
		fireEvent.keyDown(handle, { key: 'ArrowUp' })
		expect(root.style.getPropertyValue('--task-term-h')).toBe('300px')
		for (let step = 0; step < 20; step++) fireEvent.keyDown(handle, { key: 'ArrowDown' })
		expect(root.style.getPropertyValue('--task-term-h')).toBe('120px')
	})

	it('grows a pane on its top edge as the pointer drags up', () => {
		const { handle, root } = terminalPane()
		handle.setPointerCapture = vi.fn()
		fireEvent.pointerDown(handle, { button: 0, clientY: 500, pointerId: 1 })
		fireEvent.pointerMove(handle, { clientY: 400, pointerId: 1 })
		expect(root.style.getPropertyValue('--task-term-h')).toBe('380px')
		expect(root).toHaveClass('pane-resizing-rows')
		fireEvent.pointerUp(handle, { pointerId: 1 })
		expect(root).not.toHaveClass('pane-resizing-rows')
		expect(localStorage.getItem('hl-min-width-task-term')).toBe('380')
	})

	it('resets to the default height on double-click', () => {
		const { handle, root } = terminalPane()
		fireEvent.keyDown(handle, { key: 'ArrowUp' })
		fireEvent.doubleClick(handle)
		expect(root.style.getPropertyValue('--task-term-h')).toBe('')
		expect(localStorage.getItem('hl-min-width-task-term')).toBeNull()
	})
})
