/**
 * A pseudo-terminal running one process. The terminal service only sees this interface: Vitest runs
 * on Node, where `Bun.spawn` doesn't exist, so tests inject a fake spawner.
 */
export interface Pty {
	write(bytes: Uint8Array): void
	resize(cols: number, rows: number): void
	/** Hang up the terminal and end its process; onExit still fires. */
	kill(): void
}

export interface PtySpawnOptions {
	readonly cwd: string
	readonly env: Record<string, string>
	readonly cols: number
	readonly rows: number
	readonly onData: (bytes: Uint8Array) => void
	/** Once, after the last output; the exit code, or null when the process died from a signal. */
	readonly onExit: (code: number | null) => void
}

export interface PtySpawner {
	/** Start `argv` on a new PTY. Throws when the process can't start (missing binary or cwd). */
	spawn(argv: readonly string[], options: PtySpawnOptions): Pty
}

/** Output is batched this long before it is framed, so a burst becomes a few frames, not thousands. */
export const PTY_OUTPUT_BATCH_MS = 4
/** How long to wait for the PTY's end-of-file after the process exits (a background child may hold it). */
const EOF_GRACE_MS = 250
/** How long a hung-up process gets before SIGKILL. */
const KILL_GRACE_MS = 2_000

function concat(chunks: readonly Uint8Array[]): Uint8Array {
	if (chunks.length === 1 && chunks[0]) return chunks[0]
	const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}
	return out
}

/**
 * Bun's built-in PTY: `Bun.spawn(argv, { terminal })`. The terminal's own `exit` callback reports the
 * PTY's end-of-file status, not the process's, so the exit code comes from `proc.exited`.
 */
export const bunPtySpawner: PtySpawner = {
	spawn(argv, options) {
		let pending: Uint8Array[] = []
		let flushTimer: ReturnType<typeof setTimeout> | undefined
		let ended = false
		const flush = () => {
			flushTimer = undefined
			if (pending.length === 0) return
			const bytes = concat(pending)
			pending = []
			options.onData(bytes)
		}
		let eof!: () => void
		const reachedEof = new Promise<void>((resolve) => {
			eof = resolve
		})
		const proc = Bun.spawn([...argv], {
			cwd: options.cwd,
			env: options.env,
			terminal: {
				cols: options.cols,
				rows: options.rows,
				data(_terminal, data) {
					if (ended) return
					// Bun reuses its read buffer: copy before holding on to it.
					pending.push(new Uint8Array(data))
					flushTimer ??= setTimeout(flush, PTY_OUTPUT_BATCH_MS)
				},
				exit() {
					eof()
				},
			},
		})
		const terminal = proc.terminal
		if (!terminal) {
			proc.kill('SIGKILL')
			throw new Error('Bun did not allocate a terminal for the process')
		}
		void proc.exited.then(async (code) => {
			await Promise.race([reachedEof, new Promise((resolve) => setTimeout(resolve, EOF_GRACE_MS))])
			if (flushTimer) clearTimeout(flushTimer)
			flush()
			ended = true
			if (!terminal.closed) terminal.close()
			options.onExit(proc.signalCode ? null : code)
		})
		return {
			write(bytes) {
				if (!terminal.closed) terminal.write(new Uint8Array(bytes))
			},
			resize(cols, rows) {
				if (!terminal.closed) terminal.resize(cols, rows)
			},
			kill() {
				if (proc.exitCode !== null || proc.signalCode) return
				proc.kill('SIGHUP')
				const timer = setTimeout(() => {
					if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
				}, KILL_GRACE_MS)
				timer.unref?.()
			},
		}
	},
}
