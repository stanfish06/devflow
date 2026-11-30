/**
 * The user's input from the browser pane, replayed on the page through Playwright's mouse and
 * keyboard (CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` underneath). Coordinates
 * are the frame's CSS pixels, which are the page's.
 *
 * Every event carries the modifier keys the user held, and the dispatcher presses or releases
 * modifiers to match before replaying it. A key-up the pane never saw (the user switched windows
 * while holding Shift) therefore cannot leave a modifier stuck on the page.
 */
import { BROWSER_MODIFIER, type BrowserInputEvent } from '@devflow/api-contract/lib/browser'
import type { Keyboard, Mouse } from 'playwright-core'

export interface InputTarget {
	readonly mouse: Pick<Mouse, 'move' | 'down' | 'up' | 'wheel'>
	readonly keyboard: Pick<Keyboard, 'down' | 'up' | 'insertText'>
}

type Modifier = 'Alt' | 'Control' | 'Meta' | 'Shift'

const MODIFIER_BITS: ReadonlyArray<readonly [Modifier, number]> = [
	['Alt', BROWSER_MODIFIER.alt],
	['Control', BROWSER_MODIFIER.ctrl],
	['Meta', BROWSER_MODIFIER.meta],
	['Shift', BROWSER_MODIFIER.shift],
]

const isModifier = (key: string): key is Modifier =>
	key === 'Alt' || key === 'Control' || key === 'Meta' || key === 'Shift'

function modifiersOf(mask: number): Set<Modifier> {
	const held = new Set<Modifier>()
	for (const [name, bit] of MODIFIER_BITS) if ((mask & bit) !== 0) held.add(name)
	return held
}

/** Playwright rejects key names it does not know (`Dead`, `Unidentified`, `Process`). */
const isUnknownKey = (error: unknown) => error instanceof Error && error.message.includes('Unknown key')

export interface InputDispatcher {
	dispatch(target: InputTarget, event: BrowserInputEvent): Promise<void>
}

/** One dispatcher per page: it remembers which modifiers it pressed there. */
export function makeInputDispatcher(): InputDispatcher {
	const held = new Set<Modifier>()

	const syncModifiers = async (target: InputTarget, wanted: ReadonlySet<Modifier>) => {
		for (const name of [...held]) {
			if (wanted.has(name)) continue
			held.delete(name)
			await target.keyboard.up(name)
		}
		for (const name of wanted) {
			if (held.has(name)) continue
			held.add(name)
			await target.keyboard.down(name)
		}
	}

	const key = async (target: InputTarget, action: 'down' | 'up', name: string) => {
		try {
			await (action === 'down' ? target.keyboard.down(name) : target.keyboard.up(name))
		} catch (error) {
			if (!isUnknownKey(error)) throw error
		}
	}

	return {
		dispatch: async (target, event) => {
			if (event.type === 'text') {
				await target.keyboard.insertText(event.text)
				return
			}
			const wanted = modifiersOf(event.modifiers)
			if (event.type === 'key' && isModifier(event.key)) {
				// The event is the modifier itself going down or up.
				if (event.action === 'down') wanted.add(event.key)
				else wanted.delete(event.key)
				await syncModifiers(target, wanted)
				return
			}
			await syncModifiers(target, wanted)
			switch (event.type) {
				case 'key':
					await key(target, event.action, event.key)
					return
				case 'wheel':
					await target.mouse.move(event.x, event.y)
					await target.mouse.wheel(event.deltaX, event.deltaY)
					return
				case 'mouse': {
					await target.mouse.move(event.x, event.y)
					if (event.action === 'move') return
					const options = { button: event.button ?? 'left', clickCount: Math.max(1, event.clickCount ?? 1) }
					await (event.action === 'down' ? target.mouse.down(options) : target.mouse.up(options))
					return
				}
			}
		},
	}
}
