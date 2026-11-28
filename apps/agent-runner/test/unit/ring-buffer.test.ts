import { describe, expect, it } from 'vitest'

import { RingBuffer, TERMINAL_REPLAY_BYTES } from '@/devflow/terminal/ring-buffer'

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const ascii = (value: string) => new TextEncoder().encode(value)

/** `length` bytes counting up from `from`, wrapping at 256, so order is checkable anywhere. */
const counting = (from: number, length: number) => Uint8Array.from({ length }, (_, index) => (from + index) % 256)

describe('RingBuffer', () => {
	it('holds 1 MiB by default', () => {
		expect(new RingBuffer().capacity).toBe(TERMINAL_REPLAY_BYTES)
		expect(TERMINAL_REPLAY_BYTES).toBe(1024 * 1024)
	})

	it('returns what was written, oldest first, until it fills', () => {
		const ring = new RingBuffer(16)
		expect(ring.snapshot()).toEqual(new Uint8Array())
		ring.push(ascii('hello '))
		ring.push(ascii('world'))
		expect(text(ring.snapshot())).toBe('hello world')
		expect(ring.length).toBe(11)
	})

	it('drops the oldest bytes once full, across many wraps', () => {
		const ring = new RingBuffer(10)
		ring.push(ascii('0123456'))
		ring.push(ascii('789ab'))
		expect(text(ring.snapshot())).toBe('23456789ab')
		ring.push(ascii('cdefghij'))
		expect(text(ring.snapshot())).toBe('abcdefghij')
		for (const character of 'klmnopq') ring.push(ascii(character))
		expect(text(ring.snapshot())).toBe('hijklmnopq')
		expect(ring.length).toBe(10)
	})

	it('keeps only the tail of a write larger than the ring', () => {
		const ring = new RingBuffer(4)
		ring.push(ascii('ab'))
		ring.push(ascii('0123456789'))
		expect(text(ring.snapshot())).toBe('6789')
	})

	it('wraps at 1 MiB without splitting the snapshot order', () => {
		const ring = new RingBuffer()
		const chunk = 4093 // co-prime with the capacity, so writes straddle the wrap point
		let written = 0
		while (written < TERMINAL_REPLAY_BYTES * 2.5) {
			ring.push(counting(written, chunk))
			written += chunk
		}
		const snapshot = ring.snapshot()
		expect(snapshot.length).toBe(TERMINAL_REPLAY_BYTES)
		expect(snapshot).toEqual(counting(written - TERMINAL_REPLAY_BYTES, TERMINAL_REPLAY_BYTES))
	})

	it('snapshots a copy, and clears', () => {
		const ring = new RingBuffer(8)
		ring.push(ascii('abc'))
		const snapshot = ring.snapshot()
		snapshot[0] = 0
		expect(text(ring.snapshot())).toBe('abc')
		ring.clear()
		expect(ring.length).toBe(0)
		expect(ring.snapshot()).toEqual(new Uint8Array())
	})

	it('refuses a capacity below one byte', () => {
		expect(() => new RingBuffer(0)).toThrow()
	})
})
