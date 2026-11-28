import type { BrowserCommand } from '@devflow/api-contract/lib/browser'
import { describe, expect, it, vi } from 'vitest'

import { createInputSender, modifiersOf, toFramePoint } from './browser'

const NO_KEYS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }

describe('toFramePoint', () => {
	const frame = { width: 1280, height: 800 }

	it('scales a point on the canvas to the page', () => {
		const box = { left: 10, top: 20, width: 640, height: 400 }
		expect(toFramePoint({ x: 10, y: 20 }, box, frame)).toEqual({ x: 0, y: 0 })
		expect(toFramePoint({ x: 330, y: 220 }, box, frame)).toEqual({ x: 640, y: 400 })
	})

	it('accounts for the letterbox bars, and a point in them is off the page', () => {
		// A 1000×400 box draws the 1280×800 frame 640 px wide, centered: 180 px bars on each side.
		const box = { left: 0, top: 0, width: 1000, height: 400 }
		expect(toFramePoint({ x: 180, y: 0 }, box, frame)).toEqual({ x: 0, y: 0 })
		expect(toFramePoint({ x: 500, y: 200 }, box, frame)).toEqual({ x: 640, y: 400 })
		expect(toFramePoint({ x: 100, y: 200 }, box, frame)).toBeNull()
		expect(toFramePoint({ x: 900, y: 200 }, box, frame)).toBeNull()
		expect(toFramePoint({ x: 500, y: 200 }, { left: 0, top: 0, width: 0, height: 0 }, frame)).toBeNull()
	})

	it('clamps a point off the page to its nearest edge, for a drag that leaves it', () => {
		const box = { left: 0, top: 0, width: 1000, height: 400 }
		expect(toFramePoint({ x: 100, y: 200 }, box, frame, { clamp: true })).toEqual({ x: 0, y: 400 })
		expect(toFramePoint({ x: 900, y: -50 }, box, frame, { clamp: true })).toEqual({ x: 1280, y: 0 })
		expect(toFramePoint({ x: 1100, y: 500 }, box, frame, { clamp: true })).toEqual({ x: 1280, y: 800 })
	})
})

describe('modifiersOf', () => {
	it('packs the held modifiers into the bit mask', () => {
		expect(modifiersOf(NO_KEYS)).toBe(0)
		expect(modifiersOf({ ...NO_KEYS, shiftKey: true, ctrlKey: true })).toBe(10)
		expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15)
	})
})

describe('createInputSender', () => {
	/** A send whose requests the test answers one at a time. */
	function manualSend() {
		const sent: BrowserCommand[] = []
		const answers: Array<() => void> = []
		const send = vi.fn(
			(command: BrowserCommand) =>
				new Promise<void>((resolve) => {
					sent.push(command)
					answers.push(resolve)
				}),
		)
		const answer = async () => {
			answers.shift()?.()
			await new Promise((resolve) => setTimeout(resolve, 0))
		}
		return { send, sent, answer }
	}
	const move = (x: number) => ({ type: 'mouse', action: 'move', x, y: 0, modifiers: 0 }) as const
	const wheel = (deltaY: number) => ({ type: 'wheel', x: 0, y: 0, deltaX: 0, deltaY, modifiers: 0 }) as const

	it('keeps one request in flight and batches what arrives meanwhile, in order', async () => {
		const { send, sent, answer } = manualSend()
		const sender = createInputSender(send)
		sender.push({ type: 'key', action: 'down', key: 'a', modifiers: 0 })
		sender.push({ type: 'key', action: 'up', key: 'a', modifiers: 0 })
		sender.push({ type: 'key', action: 'down', key: 'b', modifiers: 0 })
		expect(send).toHaveBeenCalledOnce()
		await answer()
		expect(sent).toEqual([
			{ type: 'input', events: [{ type: 'key', action: 'down', key: 'a', modifiers: 0 }] },
			{
				type: 'input',
				events: [
					{ type: 'key', action: 'up', key: 'a', modifiers: 0 },
					{ type: 'key', action: 'down', key: 'b', modifiers: 0 },
				],
			},
		])
	})

	it('collapses moves in a row to the last, and adds up wheel turns in a row', async () => {
		const { send, sent, answer } = manualSend()
		const sender = createInputSender(send)
		sender.push({ type: 'text', text: 'first' })
		for (const x of [1, 2, 3]) sender.push(move(x))
		sender.push(wheel(100))
		sender.push(wheel(20))
		sender.push(move(4))
		await answer()
		expect(sent[1]).toEqual({ type: 'input', events: [move(3), wheel(120), move(4)] })
	})

	it('keeps sending after a request fails', async () => {
		const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true)
		const sender = createInputSender(send)
		sender.push(move(1))
		sender.push(move(2))
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
		expect(send).toHaveBeenLastCalledWith({ type: 'input', events: [move(2)] })
	})
})
