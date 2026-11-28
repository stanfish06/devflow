import { randomBytes } from 'node:crypto'
import { type IncomingMessage, type Server, STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'

import {
	type ClientControl,
	decodeChannelFrame,
	encodeChannelFrame,
	type HostControl,
	type HostOpen,
	parseClientControl,
	parseHostControl,
	type ServerControl,
	TERMINAL_CHANNEL_ID_BYTES,
	TERMINAL_CONNECT_PATH,
	TERMINAL_DAEMON_PATH,
	TERMINAL_MAX_DIMENSION,
	TERMINAL_SUBPROTOCOL,
} from '@devflow/schemas/zod/terminal/protocol'
import { type RawData, WebSocket, WebSocketServer } from 'ws'

import { logger } from '../lib/logger'
import type { TerminalAuthorizer } from './authorize'
import { offeredProtocols } from './tokens'

/**
 * The task terminal relay: the system's only WebSocket endpoint.
 *
 * - `/terminals/daemon`: each daemon dials out and holds one socket for its host. It authenticates
 *   with its usual `x-daemon-authorization` header. A newer socket for the same host replaces the
 *   older one.
 * - `/terminals/connect?taskId&sessionId&cols&rows[&attach=only]`: one client socket per terminal,
 *   authorized at upgrade time (see authorize.ts). The relay mints a channel id for it and asks the
 *   host's daemon to open (or reattach to) the shell under that id. `attach=only` reattaches or
 *   fails, never starting a new shell; a client reconnecting after a drop asks for it.
 *
 * A client socket that closes detaches its channel and the daemon keeps the shell; only an explicit
 * `{t:'close'}` ends it. When a daemon socket drops, its clients are closed with `host offline`.
 *
 * Bytes and controls pass through; the relay keeps no terminal state beyond the channel map.
 */
export interface TerminalRelay {
	/** Take an HTTP upgrade if it is for a terminal path; false leaves the socket to the caller. */
	handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean
	/** Close every socket. */
	close(): void
}

export interface TerminalRelayOptions {
	/** How often sockets are pinged; one missed pong drops the socket. */
	readonly pingIntervalMs?: number
}

interface Channel {
	readonly id: string
	readonly client: WebSocket
	readonly daemon: WebSocket
}

const HOST_OFFLINE = 'host offline'
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const newChannelId = () => randomBytes(TERMINAL_CHANNEL_ID_BYTES).toString('hex')

function toBytes(data: RawData): Uint8Array {
	if (Array.isArray(data)) return Buffer.concat(data)
	if (data instanceof ArrayBuffer) return new Uint8Array(data)
	return data
}

const toText = (data: RawData) => Buffer.from(toBytes(data)).toString('utf8')

function dimension(value: string | null, fallback: number): number {
	const parsed = Number(value)
	return Number.isInteger(parsed) && parsed >= 1 && parsed <= TERMINAL_MAX_DIMENSION ? parsed : fallback
}

function reject(socket: Duplex, status: number): void {
	if (!socket.writable) {
		socket.destroy()
		return
	}
	socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function sendJson(socket: WebSocket, message: ServerControl | HostControl): void {
	if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
}

function sendBytes(socket: WebSocket, bytes: Uint8Array): void {
	if (socket.readyState === WebSocket.OPEN) socket.send(bytes, { binary: true })
}

export function createTerminalRelay(authorizer: TerminalAuthorizer, options: TerminalRelayOptions = {}): TerminalRelay {
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_PAYLOAD_BYTES,
		// Echo only the terminal subprotocol, never the bearer token offered beside it.
		handleProtocols: (protocols) => (protocols.has(TERMINAL_SUBPROTOCOL) ? TERMINAL_SUBPROTOCOL : false),
	})
	const daemons = new Map<string, WebSocket>()
	const channels = new Map<string, Channel>()
	const alive = new WeakSet<WebSocket>()

	const watch = (socket: WebSocket) => {
		alive.add(socket)
		socket.on('pong', () => alive.add(socket))
		socket.on('error', (error) => logger.warn(`terminal socket error: ${error.message}`))
	}
	const pinger = setInterval(() => {
		for (const socket of wss.clients) {
			if (!alive.has(socket)) {
				socket.terminate()
				continue
			}
			alive.delete(socket)
			socket.ping()
		}
	}, options.pingIntervalMs ?? 30_000)
	pinger.unref?.()

	const endChannel = (channel: Channel, reason: string) => {
		channels.delete(channel.id)
		sendJson(channel.client, { t: 'exited', code: null, reason })
		channel.client.close(1000, reason)
	}

	const onDaemon = (daemon: WebSocket, hostId: string) => {
		watch(daemon)
		const previous = daemons.get(hostId)
		daemons.set(hostId, daemon)
		previous?.close(4000, 'replaced by a newer connection')
		logger.info(`terminal daemon connected for host ${hostId}`)

		daemon.on('message', (data, isBinary) => {
			if (isBinary) {
				const frame = decodeChannelFrame(toBytes(data))
				const channel = frame ? channels.get(frame.id) : undefined
				if (frame && channel?.daemon === daemon) sendBytes(channel.client, frame.bytes)
				return
			}
			const control = parseHostControl(toText(data))
			if (
				control?.t !== 'starting' &&
				control?.t !== 'opened' &&
				control?.t !== 'attach' &&
				control?.t !== 'exited'
			)
				return
			const channel = channels.get(control.id)
			if (channel?.daemon !== daemon) return
			if (control.t === 'starting') {
				sendJson(channel.client, { t: 'starting', detail: control.detail })
				return
			}
			if (control.t !== 'exited') {
				const shell = { kind: control.kind, cwd: control.cwd, target: control.target }
				sendJson(channel.client, control.t === 'opened' ? { t: 'opened', ...shell } : { t: 'attach', ...shell })
				return
			}
			channels.delete(channel.id)
			sendJson(channel.client, { t: 'exited', code: control.code, reason: control.reason })
			channel.client.close(1000, 'exited')
		})
		daemon.on('close', () => {
			if (daemons.get(hostId) === daemon) daemons.delete(hostId)
			for (const channel of [...channels.values()])
				if (channel.daemon === daemon) endChannel(channel, HOST_OFFLINE)
			logger.info(`terminal daemon disconnected for host ${hostId}`)
		})
	}

	const onClient = (
		client: WebSocket,
		open: {
			taskId: string
			sessionId: string
			userId: string
			hostId: string
			cols: number
			rows: number
			attachOnly: boolean
		},
	) => {
		watch(client)
		const daemon = daemons.get(open.hostId)
		if (!daemon || daemon.readyState !== WebSocket.OPEN) {
			sendJson(client, { t: 'exited', code: null, reason: HOST_OFFLINE })
			client.close(1000, HOST_OFFLINE)
			return
		}
		const id = newChannelId()
		channels.set(id, { id, client, daemon })
		const opening: HostOpen = {
			t: 'open',
			id,
			taskId: open.taskId,
			sessionId: open.sessionId,
			userId: open.userId,
			cols: open.cols,
			rows: open.rows,
		}
		if (open.attachOnly) opening.attachOnly = true
		sendJson(daemon, opening)

		client.on('message', (data, isBinary) => {
			const channel = channels.get(id)
			if (channel?.client !== client) return
			if (isBinary) {
				sendBytes(channel.daemon, encodeChannelFrame(id, toBytes(data)))
				return
			}
			const control: ClientControl | null = parseClientControl(toText(data))
			if (control?.t === 'resize')
				sendJson(channel.daemon, { t: 'resize', id, cols: control.cols, rows: control.rows })
			if (control?.t === 'restart') sendJson(channel.daemon, { t: 'restart', id })
			// The daemon ends the shell (telling any other client attached to it); this one is done now.
			if (control?.t === 'close') {
				channels.delete(id)
				sendJson(channel.daemon, { t: 'close', id })
				sendJson(client, { t: 'exited', code: null, reason: 'closed' })
				client.close(1000, 'closed')
			}
		})
		// A socket that goes away without asking to close only detaches: the shell keeps running for
		// the next socket (a reload, a task switch, a dropped network) to reattach to.
		client.on('close', () => {
			const channel = channels.get(id)
			if (channel?.client !== client) return
			channels.delete(id)
			sendJson(channel.daemon, { t: 'detach', id })
		})
	}

	const acceptDaemon = async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const header = request.headers['x-daemon-authorization']
		const claims = await authorizer.authorizeDaemon(Array.isArray(header) ? header[0] : header)
		if (!claims) return reject(socket, 401)
		wss.handleUpgrade(request, socket, head, (daemon) => onDaemon(daemon, claims.hostId))
	}

	const acceptClient = async (request: IncomingMessage, socket: Duplex, head: Buffer, url: URL) => {
		const taskId = url.searchParams.get('taskId') ?? ''
		const sessionId = url.searchParams.get('sessionId') ?? ''
		const offered = offeredProtocols(request.headers['sec-websocket-protocol'])
		if (!UUID.test(taskId) || !UUID.test(sessionId) || !offered.terminal) return reject(socket, 400)
		const authorization = await authorizer.authorizeTerminal({ token: offered.bearer, taskId, sessionId })
		if (!authorization.ok) return reject(socket, authorization.status)
		const open = {
			taskId,
			sessionId,
			userId: authorization.userId,
			hostId: authorization.hostId,
			cols: dimension(url.searchParams.get('cols'), 80),
			rows: dimension(url.searchParams.get('rows'), 24),
			attachOnly: url.searchParams.get('attach') === 'only',
		}
		wss.handleUpgrade(request, socket, head, (client) => onClient(client, open))
	}

	return {
		handleUpgrade(request, socket, head) {
			const url = new URL(request.url ?? '/', 'http://relay.invalid')
			const accept =
				url.pathname === TERMINAL_DAEMON_PATH
					? () => acceptDaemon(request, socket, head)
					: url.pathname === TERMINAL_CONNECT_PATH
						? () => acceptClient(request, socket, head, url)
						: null
			if (!accept) return false
			// Authorization is async; a peer that hangs up meanwhile must not crash the process.
			socket.on('error', () => socket.destroy())
			accept().catch((error: unknown) => {
				logger.error('terminal upgrade failed', error)
				reject(socket, 500)
			})
			return true
		},
		close() {
			clearInterval(pinger)
			for (const socket of wss.clients) socket.terminate()
			daemons.clear()
			channels.clear()
			wss.close()
		},
	}
}

/** Serve the relay on a node:http server's `upgrade` event; any other upgrade is refused. */
export function attachTerminalRelay(
	server: Server,
	authorizer: TerminalAuthorizer,
	options?: TerminalRelayOptions,
): TerminalRelay {
	const relay = createTerminalRelay(authorizer, options)
	server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		if (!relay.handleUpgrade(request, socket, head)) socket.destroy()
	})
	return relay
}
