/**
 * A minimal SOCKS5 server (RFC 1928): no authentication, CONNECT only. Chromium sends every request
 * of the task browser here, and `dial` opens the connection from wherever the agent runs, so the
 * browser's `localhost` is the agent's. Host names arrive unresolved (SOCKS5 resolves at the proxy),
 * which lets the sandbox resolve them too.
 *
 * It listens on the daemon host's loopback only. Chromium supports no SOCKS authentication, so any
 * local process could use it, as with the ssh `-D` forwards of the VM sandboxes.
 */
import { createServer, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

/** Opens a connection to `host:port` from inside the sandbox. */
export type SocksDial = (host: string, port: number) => Promise<Duplex>

export interface SocksServer {
	readonly port: number
	/** Stops listening and drops every open connection. */
	close(): Promise<void>
}

/** SOCKS5 reply codes (RFC 1928 section 6). */
export const SOCKS_REPLY = {
	succeeded: 0x00,
	generalFailure: 0x01,
	networkUnreachable: 0x03,
	hostUnreachable: 0x04,
	connectionRefused: 0x05,
	ttlExpired: 0x06,
	commandNotSupported: 0x07,
	addressTypeNotSupported: 0x08,
} as const

const VERSION = 0x05
const NO_AUTHENTICATION = 0x00
const NO_ACCEPTABLE_METHODS = 0xff
const CONNECT = 0x01
const ADDRESS_IPV4 = 0x01
const ADDRESS_DOMAIN = 0x03
const ADDRESS_IPV6 = 0x04
/** A client that has not finished the handshake by then is dropped. */
const HANDSHAKE_TIMEOUT_MS = 10_000

/** The reply for a failed dial, from the error's `code` (as Node's net errors carry it). */
export function socksReplyFor(error: unknown): number {
	const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
	switch (code) {
		case 'ECONNREFUSED':
			return SOCKS_REPLY.connectionRefused
		case 'ENOTFOUND':
		case 'EAI_AGAIN':
		case 'EAI_NONAME':
		case 'EHOSTUNREACH':
		case 'EHOSTDOWN':
			return SOCKS_REPLY.hostUnreachable
		case 'ENETUNREACH':
			return SOCKS_REPLY.networkUnreachable
		case 'ETIMEDOUT':
			return SOCKS_REPLY.ttlExpired
		default:
			return SOCKS_REPLY.generalFailure
	}
}

const reply = (code: number) => Buffer.from([VERSION, code, 0x00, ADDRESS_IPV4, 0, 0, 0, 0, 0, 0])

/** Reads exact byte counts from a socket in flowing mode; `detach` hands back what is left over. */
function byteReader(socket: Socket) {
	let buffered = Buffer.alloc(0)
	let waiting: { readonly size: number; readonly resolve: (bytes: Buffer) => void } | undefined
	const flush = () => {
		if (!waiting || buffered.length < waiting.size) return
		const { size, resolve } = waiting
		waiting = undefined
		const bytes = buffered.subarray(0, size)
		buffered = buffered.subarray(size)
		resolve(bytes)
	}
	const onData = (chunk: Buffer) => {
		buffered = Buffer.concat([buffered, chunk])
		flush()
	}
	socket.on('data', onData)
	return {
		/** Resolves once `size` bytes arrived; never resolves if the socket closes first. */
		read: (size: number) =>
			new Promise<Buffer>((resolve) => {
				waiting = { size, resolve }
				flush()
			}),
		detach: (): Buffer => {
			socket.off('data', onData)
			socket.pause()
			return buffered
		},
	}
}

function ipv6(bytes: Buffer): string {
	const groups: string[] = []
	for (let index = 0; index < 16; index += 2) groups.push(bytes.readUInt16BE(index).toString(16))
	return groups.join(':')
}

/** Reads the greeting and the CONNECT request; null when the client was refused. */
async function handshake(
	socket: Socket,
	read: (size: number) => Promise<Buffer>,
): Promise<{ readonly host: string; readonly port: number } | null> {
	const [version = 0, methodCount = 0] = await read(2)
	if (version !== VERSION) {
		socket.destroy()
		return null
	}
	const methods = await read(methodCount)
	if (!methods.includes(NO_AUTHENTICATION)) {
		socket.end(Buffer.from([VERSION, NO_ACCEPTABLE_METHODS]))
		return null
	}
	socket.write(Buffer.from([VERSION, NO_AUTHENTICATION]))

	const [requestVersion, command, , addressType] = await read(4)
	if (requestVersion !== VERSION) {
		socket.destroy()
		return null
	}
	let host: string
	switch (addressType) {
		case ADDRESS_IPV4:
			host = [...(await read(4))].join('.')
			break
		case ADDRESS_DOMAIN: {
			const [length = 0] = await read(1)
			host = (await read(length)).toString('latin1')
			break
		}
		case ADDRESS_IPV6:
			host = ipv6(await read(16))
			break
		default:
			socket.end(reply(SOCKS_REPLY.addressTypeNotSupported))
			return null
	}
	const port = (await read(2)).readUInt16BE(0)
	if (command !== CONNECT) {
		socket.end(reply(SOCKS_REPLY.commandNotSupported))
		return null
	}
	return { host, port }
}

function serve(socket: Socket, dial: SocksDial): void {
	socket.on('error', () => socket.destroy())
	socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => socket.destroy())
	const reader = byteReader(socket)
	void (async () => {
		const target = await handshake(socket, reader.read)
		if (target === null) return
		let upstream: Duplex
		try {
			upstream = await dial(target.host, target.port)
		} catch (error) {
			if (!socket.destroyed) socket.end(reply(socksReplyFor(error)))
			return
		}
		if (socket.destroyed) {
			upstream.destroy()
			return
		}
		socket.setTimeout(0)
		const early = reader.detach()
		const closeBoth = () => {
			socket.destroy()
			upstream.destroy()
		}
		upstream.on('error', closeBoth)
		// An upstream that ends cleanly ends the client through the pipe; one torn down does here.
		upstream.on('close', () => {
			if (!socket.writableEnded) socket.end()
		})
		socket.on('close', () => upstream.destroy())
		socket.write(reply(SOCKS_REPLY.succeeded))
		if (early.length > 0) upstream.write(early)
		socket.pipe(upstream)
		upstream.pipe(socket)
	})().catch(() => socket.destroy())
}

/** Starts a SOCKS5 server on 127.0.0.1 at a free port. */
export function startSocksServer(dial: SocksDial): Promise<SocksServer> {
	const sockets = new Set<Socket>()
	// Half-open: a client that ends its side still gets the rest of the response.
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		sockets.add(socket)
		socket.once('close', () => sockets.delete(socket))
		serve(socket, dial)
	})
	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject)
			const address = server.address()
			if (typeof address !== 'object' || address === null) {
				server.close()
				reject(new Error('The SOCKS server has no TCP address'))
				return
			}
			resolve({
				port: address.port,
				close: () =>
					new Promise<void>((resolveClose) => {
						for (const socket of sockets) socket.destroy()
						server.close(() => resolveClose())
					}),
			})
		})
	})
}
