/** How much of a terminal's recent output is kept for replay to a client that reattaches. */
export const TERMINAL_REPLAY_BYTES = 1024 * 1024

/**
 * The most recent `capacity` bytes written, oldest first. Once full, each write overwrites the
 * oldest bytes. The backing store grows on demand up to `capacity`, so a quiet shell stays small.
 */
export class RingBuffer {
	private buffer = new Uint8Array(0)
	/** Where the oldest byte is. */
	private start = 0
	private size = 0

	constructor(readonly capacity: number = TERMINAL_REPLAY_BYTES) {
		if (!Number.isInteger(capacity) || capacity < 1) throw new Error(`Invalid ring buffer capacity: ${capacity}`)
	}

	/** How many bytes are held. */
	get length(): number {
		return this.size
	}

	push(bytes: Uint8Array): void {
		if (bytes.length === 0) return
		// Only the tail of an oversized write can survive.
		const input = bytes.length > this.capacity ? bytes.subarray(bytes.length - this.capacity) : bytes
		this.reserve(Math.min(this.capacity, this.size + input.length))
		const length = this.buffer.length
		const end = (this.start + this.size) % length
		const first = Math.min(input.length, length - end)
		this.buffer.set(input.subarray(0, first), end)
		if (first < input.length) this.buffer.set(input.subarray(first), 0)
		// Bytes past the end overwrote the oldest ones.
		const overflow = Math.max(0, this.size + input.length - length)
		this.size -= overflow
		this.size += input.length
		this.start = (this.start + overflow) % length
	}

	/** A copy of every held byte, oldest first. */
	snapshot(): Uint8Array {
		const out = new Uint8Array(this.size)
		const length = this.buffer.length
		if (this.size === 0) return out
		const first = Math.min(this.size, length - this.start)
		out.set(this.buffer.subarray(this.start, this.start + first), 0)
		if (first < this.size) out.set(this.buffer.subarray(0, this.size - first), first)
		return out
	}

	clear(): void {
		this.buffer = new Uint8Array(0)
		this.start = 0
		this.size = 0
	}

	/** Grow the backing store to hold `needed` bytes, unrolling the ring so the oldest byte is at 0. */
	private reserve(needed: number): void {
		if (needed <= this.buffer.length) return
		const grown = new Uint8Array(Math.min(this.capacity, Math.max(needed, this.buffer.length * 2, 4096)))
		grown.set(this.snapshot(), 0)
		this.buffer = grown
		this.start = 0
	}
}
