import { decodeChannelFrame, parseHostControl, TERMINAL_DAEMON_PATH } from '@devflow/schemas/zod/terminal/protocol'
import { type RawData, WebSocket } from 'ws'

import logger from '@/logger'

import { bunPtySpawner, type PtySpawner } from './pty'
import type { TerminalEnvSources } from './terminal-env'
import { type TerminalOutbound, TerminalService, type TerminalSources } from './terminal-service'

export interface TerminalLinkInput {
	readonly syncOrigin: string
	readonly token: string
	readonly hostId: string
	readonly collections: TerminalSources
	/** The session's GitHub credentials and commit attribution, for the agent's env. */
	readonly environment: TerminalEnvSources
	readonly spawner?: PtySpawner
	/** Overrides DEVFLOW_TERMINAL_IDLE_MINUTES. */
	readonly idleTimeoutMs?: number
}

export interface TerminalLink {
	stop(): void
}

const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 30_000

/** The relay's daemon endpoint on the sync origin, over ws(s). */
export function terminalDaemonUrl(syncOrigin: string): string {
	return `${syncOrigin.replace(/\/+$/, '').replace(/^http/, 'ws')}${TERMINAL_DAEMON_PATH}`
}

function toBytes(data: RawData): Uint8Array {
	if (Array.isArray(data)) return Buffer.concat(data)
	if (data instanceof ArrayBuffer) return new Uint8Array(data)
	return data
}

/**
 * The daemon's one socket to the terminal relay. The daemon still has no listener: it dials out to
 * the sync origin (through `ssh -R` on a remote host) and reconnects with backoff when the socket
 * drops. A drop detaches every channel but keeps the shells: clients reattach once the link is back,
 * and the idle timer ends any shell nobody comes back to.
 */
export function startTerminalLink(input: TerminalLinkInput): TerminalLink {
	const url = terminalDaemonUrl(input.syncOrigin)
	let socket: WebSocket | null = null
	let retry: ReturnType<typeof setTimeout> | undefined
	let failures = 0
	let stopped = false

	const send = (frame: TerminalOutbound) => {
		if (socket?.readyState !== WebSocket.OPEN) return
		if (frame instanceof Uint8Array) socket.send(frame, { binary: true })
		else socket.send(JSON.stringify(frame))
	}
	const service = new TerminalService({
		collections: input.collections,
		hostId: input.hostId,
		spawner: input.spawner ?? bunPtySpawner,
		environment: input.environment,
		send,
		idleTimeoutMs: input.idleTimeoutMs,
	})

	const connect = () => {
		retry = undefined
		const ws = new WebSocket(url, { headers: { 'x-daemon-authorization': input.token } })
		socket = ws
		ws.on('open', () => {
			failures = 0
			logger.info({ url }, 'Terminal relay connected')
		})
		ws.on('message', (data: RawData, isBinary: boolean) => {
			if (isBinary) {
				const frame = decodeChannelFrame(toBytes(data))
				if (frame) service.write(frame.id, frame.bytes)
				return
			}
			const control = parseHostControl(Buffer.from(toBytes(data)).toString('utf8'))
			if (control) service.handle(control)
		})
		ws.on('error', (error: Error) => logger.debug({ error: error.message, url }, 'Terminal relay socket error'))
		ws.on('close', () => {
			if (socket !== ws) return
			socket = null
			// The relay ended these channels when the socket dropped; their shells keep running.
			service.detachAll()
			if (stopped) return
			const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures) * (0.75 + Math.random() / 2)
			failures++
			retry = setTimeout(connect, delay)
			retry.unref?.()
		})
	}

	connect()
	return {
		stop() {
			stopped = true
			if (retry) clearTimeout(retry)
			service.shutdown()
			const current = socket
			socket = null
			current?.close(1000, 'daemon stopping')
		},
	}
}
