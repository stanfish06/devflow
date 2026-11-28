import {
	type ClientControl,
	parseServerControl,
	type ServerControl,
	TERMINAL_BEARER_PREFIX,
	TERMINAL_CONNECT_PATH,
	TERMINAL_SUBPROTOCOL,
} from '@devflow/schemas/zod/terminal/protocol'

export interface TerminalSocketTarget {
	readonly syncOrigin: string
	readonly taskId: string
	readonly sessionId: string
	readonly cols: number
	readonly rows: number
	/** Reattach to the running shell or fail; never start one. */
	readonly attachOnly?: boolean
}

export interface TerminalConnectionHandlers {
	onBytes(bytes: Uint8Array): void
	onControl(control: ServerControl): void
	/** The socket closed, for whatever reason; an `exited` control usually came first. */
	onClose(event: { readonly code: number; readonly reason: string }): void
}

export interface TerminalConnection {
	send(bytes: Uint8Array): void
	resize(cols: number, rows: number): void
	/** End the shell and start a fresh one. */
	restart(): void
	/** End the shell for good, then close the socket. */
	end(): void
	/** Close the socket and leave the shell running, for this client or another to reattach. */
	detach(): void
}

/** The relay's client endpoint on the sync origin, over ws(s). */
export function terminalSocketUrl(target: TerminalSocketTarget): string {
	const origin = target.syncOrigin.replace(/\/+$/, '').replace(/^http/, 'ws')
	const query = new URLSearchParams({
		taskId: target.taskId,
		sessionId: target.sessionId,
		cols: String(target.cols),
		rows: String(target.rows),
	})
	if (target.attachOnly) query.set('attach', 'only')
	return `${origin}${TERMINAL_CONNECT_PATH}?${query.toString()}`
}

/**
 * The subprotocols the client offers. Browsers can't set an Authorization header on a WebSocket, so
 * the JWT rides as `devflow.bearer.<jwt>`; the relay answers with the terminal subprotocol only.
 */
export function terminalProtocols(token: string): string[] {
	return [TERMINAL_SUBPROTOCOL, `${TERMINAL_BEARER_PREFIX}${token}`]
}

/** Open one terminal socket. Binary frames are terminal bytes; text frames are controls. */
export function connectTerminal(
	target: TerminalSocketTarget,
	token: string,
	handlers: TerminalConnectionHandlers,
): TerminalConnection {
	const socket = new WebSocket(terminalSocketUrl(target), terminalProtocols(token))
	socket.binaryType = 'arraybuffer'
	let pendingSize: { cols: number; rows: number } | null = null
	socket.addEventListener('open', () => {
		if (pendingSize) socket.send(JSON.stringify({ t: 'resize', ...pendingSize }))
		pendingSize = null
	})
	socket.addEventListener('message', (event: MessageEvent<ArrayBuffer | string>) => {
		if (typeof event.data === 'string') {
			const control = parseServerControl(event.data)
			if (control) handlers.onControl(control)
			return
		}
		handlers.onBytes(new Uint8Array(event.data))
	})
	socket.addEventListener('close', (event) => handlers.onClose({ code: event.code, reason: event.reason }))
	const control = (message: ClientControl) => {
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
	}
	return {
		send(bytes) {
			// A copy is always backed by a plain ArrayBuffer, which is what send() takes.
			if (socket.readyState === WebSocket.OPEN) socket.send(new Uint8Array(bytes))
		},
		resize(cols, rows) {
			if (socket.readyState === WebSocket.OPEN) control({ t: 'resize', cols, rows })
			else if (socket.readyState === WebSocket.CONNECTING) pendingSize = { cols, rows }
		},
		restart() {
			control({ t: 'restart' })
		},
		end() {
			control({ t: 'close' })
			socket.close(1000)
		},
		detach() {
			socket.close(1000)
		},
	}
}

type Opened = Extract<ServerControl, { t: 'opened' | 'attach' }>

/** What a terminal session tells the pane. */
export interface TerminalSessionHandlers {
	onBytes(bytes: Uint8Array): void
	/** The shell's sandbox is still coming up (a VM booting); `detail` says what is happening. */
	onStarting?(detail: string): void
	/**
	 * A shell is on the line: a fresh one (`opened`) or a running one reattached (`attach`, whose
	 * recent output follows as bytes). Either way the screen should start over.
	 */
	onOpen(control: Opened): void
	/** The socket dropped under a running shell; the session is trying to get back to it. */
	onReconnecting(attempt: number): void
	/** The shell ended, or couldn't be reached. Nothing more happens until `reconnect()`. */
	onExited(reason: string): void
}

export interface TerminalSessionOptions {
	/** Where to connect, read again for each attempt so a reconnect asks for the current size. */
	readonly target: () => Omit<TerminalSocketTarget, 'attachOnly'>
	/** A fresh token for each attempt; an hour-old one may have expired. */
	readonly token: () => Promise<string>
	readonly handlers: TerminalSessionHandlers
	readonly retry?: { readonly minMs?: number; readonly maxMs?: number; readonly attempts?: number }
	/** Opens one socket; tests replace it. */
	readonly connect?: typeof connectTerminal
}

export interface TerminalSession {
	send(bytes: Uint8Array): void
	resize(cols: number, rows: number): void
	restart(): void
	/** End the shell for good. */
	end(): void
	/** Start over after an exit: reattach to the shell if it is somehow running, else start one. */
	reconnect(): void
	/** Stop, leaving the shell running. */
	dispose(): void
}

/** Why the relay ends a channel whose host's daemon socket dropped; the shell may well live on. */
export const HOST_OFFLINE = 'host offline'

/**
 * A terminal that survives its socket. When the socket drops under a running shell (a network blip,
 * the relay restarting, the daemon's link dropping) it reconnects with backoff and asks to reattach
 * only, so the daemon replays recent output; a shell that ended meanwhile shows as ended rather than
 * being replaced. Replay needs nothing special here: it is just bytes written before live output.
 */
export function openTerminalSession(options: TerminalSessionOptions): TerminalSession {
	const connect = options.connect ?? connectTerminal
	const minMs = options.retry?.minMs ?? 1_000
	const maxMs = options.retry?.maxMs ?? 15_000
	const attempts = options.retry?.attempts ?? 8
	const { handlers } = options
	let connection: TerminalConnection | null = null
	let retry: ReturnType<typeof setTimeout> | undefined
	let failures = 0
	/** Whether a shell was on the line, so a drop is worth reconnecting to. */
	let live = false
	let disposed = false
	/** Bumped per attempt, so a late event from an abandoned socket is ignored. */
	let generation = 0

	const exited = (reason: string) => {
		live = false
		connection = null
		handlers.onExited(reason)
	}

	const dropped = (reason: string) => {
		connection = null
		if (disposed) return
		if (!live) {
			exited(reason)
			return
		}
		if (failures >= attempts) {
			exited(reason)
			return
		}
		const delay = Math.min(maxMs, minMs * 2 ** failures)
		failures++
		handlers.onReconnecting(failures)
		retry = setTimeout(() => start(true), delay)
	}

	const start = (attachOnly: boolean) => {
		retry = undefined
		const attempt = ++generation
		const current = () => !disposed && attempt === generation
		void options.token().then(
			(token) => {
				if (!current()) return
				let settled = false
				connection = connect({ ...options.target(), attachOnly }, token, {
					onBytes: (bytes) => {
						if (current()) handlers.onBytes(bytes)
					},
					onControl: (control) => {
						if (!current()) return
						// A shell is on its way: a drop now is worth reattaching to, like one to a running shell.
						if (control.t === 'starting') {
							live = true
							handlers.onStarting?.(control.detail)
							return
						}
						if (control.t !== 'exited') {
							failures = 0
							live = true
							handlers.onOpen(control)
							return
						}
						settled = true
						// The daemon's socket dropped; it may come back with the shell still running.
						if (control.reason === HOST_OFFLINE) dropped(control.reason)
						else exited(control.reason)
					},
					onClose: ({ reason }) => {
						if (!current() || settled) return
						dropped(reason || 'disconnected')
					},
				})
			},
			(error: unknown) => {
				if (current()) dropped(error instanceof Error ? error.message : String(error))
			},
		)
	}

	start(false)
	return {
		send(bytes) {
			connection?.send(bytes)
		},
		resize(cols, rows) {
			connection?.resize(cols, rows)
		},
		restart() {
			connection?.restart()
		},
		end() {
			if (retry) clearTimeout(retry)
			retry = undefined
			generation++
			const ending = connection
			connection = null
			ending?.end()
			if (!disposed) exited('closed')
		},
		reconnect() {
			if (disposed) return
			if (retry) clearTimeout(retry)
			connection?.detach()
			connection = null
			failures = 0
			live = false
			start(false)
		},
		dispose() {
			disposed = true
			if (retry) clearTimeout(retry)
			retry = undefined
			connection?.detach()
			connection = null
		},
	}
}
