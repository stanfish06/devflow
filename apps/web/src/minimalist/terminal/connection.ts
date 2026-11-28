import {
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
	close(): void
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
	return `${origin}${TERMINAL_CONNECT_PATH}?${query.toString()}`
}

/**
 * The subprotocols the client offers. Browsers can't set an Authorization header on a WebSocket, so
 * the JWT rides as `devflow.bearer.<jwt>`; the relay answers with the terminal subprotocol only.
 */
export function terminalProtocols(token: string): string[] {
	return [TERMINAL_SUBPROTOCOL, `${TERMINAL_BEARER_PREFIX}${token}`]
}

/** Open a terminal socket. Binary frames are terminal bytes; text frames are controls. */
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
	return {
		send(bytes) {
			// A copy is always backed by a plain ArrayBuffer, which is what send() takes.
			if (socket.readyState === WebSocket.OPEN) socket.send(new Uint8Array(bytes))
		},
		resize(cols, rows) {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'resize', cols, rows }))
			else if (socket.readyState === WebSocket.CONNECTING) pendingSize = { cols, rows }
		},
		close() {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'close' }))
			socket.close(1000)
		},
	}
}
