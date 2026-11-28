import { BROWSER_MODIFIER } from '@devflow/api-contract/lib/browser'
import { describe, expect, test } from 'vitest'

import { type InputTarget, makeInputDispatcher } from '@/browser/input'

/** Records each Playwright mouse and keyboard call as one line. */
function makeTarget(unknownKeys: ReadonlyArray<string> = []) {
	const calls: string[] = []
	const target: InputTarget = {
		mouse: {
			move: async (x, y) => void calls.push(`move ${x},${y}`),
			down: async (options) => void calls.push(`down ${options?.button} ×${options?.clickCount}`),
			up: async (options) => void calls.push(`up ${options?.button} ×${options?.clickCount}`),
			wheel: async (deltaX, deltaY) => void calls.push(`wheel ${deltaX},${deltaY}`),
		},
		keyboard: {
			down: async (key) => {
				if (unknownKeys.includes(key)) throw new Error(`Unknown key: "${key}"`)
				calls.push(`keydown ${key}`)
			},
			up: async (key) => {
				if (unknownKeys.includes(key)) throw new Error(`Unknown key: "${key}"`)
				calls.push(`keyup ${key}`)
			},
			insertText: async (text) => void calls.push(`text ${text}`),
		},
	}
	return { target, calls }
}

const { shift, ctrl, meta } = BROWSER_MODIFIER

describe('browser input dispatch', () => {
	test('a click moves to the point, then presses and releases the button', async () => {
		const { target, calls } = makeTarget()
		const input = makeInputDispatcher()
		await input.dispatch(target, { type: 'mouse', action: 'move', x: 5, y: 6, modifiers: 0 })
		await input.dispatch(target, {
			type: 'mouse',
			action: 'down',
			x: 10.5,
			y: 20,
			button: 'left',
			clickCount: 1,
			modifiers: 0,
		})
		await input.dispatch(target, { type: 'mouse', action: 'up', x: 10.5, y: 20, button: 'left', modifiers: 0 })
		await input.dispatch(target, {
			type: 'mouse',
			action: 'down',
			x: 10.5,
			y: 20,
			button: 'right',
			clickCount: 2,
			modifiers: 0,
		})
		expect(calls).toEqual([
			'move 5,6',
			'move 10.5,20',
			'down left ×1',
			'move 10.5,20',
			'up left ×1',
			'move 10.5,20',
			'down right ×2',
		])
	})

	test('a wheel scrolls at its point', async () => {
		const { target, calls } = makeTarget()
		await makeInputDispatcher().dispatch(target, {
			type: 'wheel',
			x: 1,
			y: 2,
			deltaX: 0,
			deltaY: 120,
			modifiers: 0,
		})
		expect(calls).toEqual(['move 1,2', 'wheel 0,120'])
	})

	test('keys and pasted text reach the keyboard', async () => {
		const { target, calls } = makeTarget()
		const input = makeInputDispatcher()
		await input.dispatch(target, { type: 'key', action: 'down', key: 'a', modifiers: 0 })
		await input.dispatch(target, { type: 'key', action: 'up', key: 'a', modifiers: 0 })
		await input.dispatch(target, { type: 'key', action: 'down', key: 'Enter', modifiers: 0 })
		await input.dispatch(target, { type: 'text', text: 'hunter2' })
		expect(calls).toEqual(['keydown a', 'keyup a', 'keydown Enter', 'text hunter2'])
	})

	test('modifiers are pressed once, held across events, and released when the user lets go', async () => {
		const { target, calls } = makeTarget()
		const input = makeInputDispatcher()
		// Shift goes down as its own key event, which already reports Shift held.
		await input.dispatch(target, { type: 'key', action: 'down', key: 'Shift', modifiers: shift })
		await input.dispatch(target, { type: 'key', action: 'down', key: 'Shift', modifiers: shift })
		await input.dispatch(target, { type: 'key', action: 'down', key: 'A', modifiers: shift })
		await input.dispatch(target, { type: 'key', action: 'up', key: 'A', modifiers: shift })
		await input.dispatch(target, { type: 'key', action: 'up', key: 'Shift', modifiers: 0 })
		expect(calls).toEqual(['keydown Shift', 'keydown A', 'keyup A', 'keyup Shift'])
	})

	test('a modifier whose key-up the pane missed is released by the next event', async () => {
		const { target, calls } = makeTarget()
		const input = makeInputDispatcher()
		// Cmd-click: the pane saw no Meta key-down, only the click's modifiers.
		await input.dispatch(target, {
			type: 'mouse',
			action: 'down',
			x: 1,
			y: 1,
			button: 'left',
			clickCount: 1,
			modifiers: meta | ctrl,
		})
		calls.length = 0
		await input.dispatch(target, { type: 'mouse', action: 'move', x: 2, y: 2, modifiers: 0 })
		expect(calls).toEqual(['keyup Control', 'keyup Meta', 'move 2,2'])
	})

	test('keys the keyboard does not know are skipped', async () => {
		const { target, calls } = makeTarget(['Dead'])
		const input = makeInputDispatcher()
		await input.dispatch(target, { type: 'key', action: 'down', key: 'Dead', modifiers: 0 })
		await input.dispatch(target, { type: 'key', action: 'down', key: 'e', modifiers: 0 })
		expect(calls).toEqual(['keydown e'])
	})
})
