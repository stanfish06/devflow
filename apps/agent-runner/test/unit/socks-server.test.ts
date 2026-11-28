import { connect, createServer, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { SOCKS_REPLY, type SocksDial, socksReplyFor, startSocksServer } from '@/browser/socks-server'

/** An echo server standing in for the dev server inside a sandbox. */
let echo: Server
let echoPort: number

beforeAll(async () => {
	echo = createServer((socket) => socket.pipe(socket))
	await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
	echoPort = (echo.address() as AddressInfo).port
})
afterAll(() => new Promise<void>((resolve) => echo.close(() => resolve())))

/** Plain TCP to the echo server, wherever the client asked to go. */
function recordingDial(dialed: string[]): SocksDial {
	return (host, port) =>
		new Promise((resolve, reject) => {
			dialed.push(`${host}:${port}`)
			const socket = connect(echoPort, '127.0.0.1')
			socket.once('connect', () => resolve(socket))
			socket.once('error', reject)
		})
}

/** A raw SOCKS5 client: send `bytes` in order, collect everything the server answers. */
class Client {
	private received = Buffer.alloc(0)
	private waiters: Array<() => void> = []
	readonly closed: Promise<void>

	constructor(private readonly socket: Socket) {
		socket.on('data', (chunk: Buffer) => {
			this.received = Buffer.concat([this.received, chunk])
			for (const waiter of this.waiters.splice(0)) waiter()
		})
		this.closed = new Promise((resolve) => socket.once('close', () => resolve()))
	}

	static async open(port: number): Promise<Client> {
		const socket = connect(port, '127.0.0.1')
		await new Promise((resolve, reject) => {
			socket.once('connect', resolve)
			socket.once('error', reject)
		})
		return new Client(socket)
	}

	send(bytes: number[] | Buffer): void {
		this.socket.write(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
	}

	/** The next `size` bytes from the server. */
	async take(size: number): Promise<Buffer> {
		while (this.received.length < size) await new Promise<void>((resolve) => this.waiters.push(resolve))
		const bytes = this.received.subarray(0, size)
		this.received = this.received.subarray(size)
		return bytes
	}

	close(): void {
		this.socket.destroy()
	}
}

const greeting = [0x05, 0x01, 0x00]
const connectDomain = (host: string, port: number) => [
	0x05,
	0x01,
	0x00,
	0x03,
	host.length,
	...Buffer.from(host),
	port >> 8,
	port & 0xff,
]

describe('SOCKS5 server', () => {
	it('connects a domain target through the dialer and relays both ways', async () => {
		const dialed: string[] = []
		const server = await startSocksServer(recordingDial(dialed))
		const client = await Client.open(server.port)
		client.send(greeting)
		expect([...(await client.take(2))]).toEqual([0x05, 0x00])
		client.send(connectDomain('localhost', 5173))
		expect((await client.take(10))[1]).toBe(SOCKS_REPLY.succeeded)
		expect(dialed).toEqual(['localhost:5173'])

		client.send(Buffer.from('GET / HTTP/1.1\r\n'))
		expect((await client.take(16)).toString()).toBe('GET / HTTP/1.1\r\n')
		client.close()
		await server.close()
	})

	it('reads IPv4 and IPv6 targets, and a request sent in one write with the greeting', async () => {
		const dialed: string[] = []
		const server = await startSocksServer(recordingDial(dialed))
		const ipv4 = await Client.open(server.port)
		// Greeting, request and first payload bytes arrive together.
		ipv4.send([...greeting, 0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x0b, 0xb8])
		expect([...(await ipv4.take(2))]).toEqual([0x05, 0x00])
		expect((await ipv4.take(10))[1]).toBe(SOCKS_REPLY.succeeded)
		ipv4.close()

		const ipv6 = await Client.open(server.port)
		ipv6.send(greeting)
		await ipv6.take(2)
		ipv6.send([0x05, 0x01, 0x00, 0x04, ...Array(15).fill(0), 1, 0x14, 0x45])
		expect((await ipv6.take(10))[1]).toBe(SOCKS_REPLY.succeeded)
		ipv6.close()

		expect(dialed).toEqual(['127.0.0.1:3000', '0:0:0:0:0:0:0:1:5189'])
		await server.close()
	})

	it('answers a refused dial with reply 0x05 and closes', async () => {
		const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
		const server = await startSocksServer(() => Promise.reject(refused))
		const client = await Client.open(server.port)
		client.send(greeting)
		await client.take(2)
		client.send(connectDomain('localhost', 9))
		expect((await client.take(10))[1]).toBe(SOCKS_REPLY.connectionRefused)
		await client.closed
		await server.close()
	})

	it('refuses clients that need authentication, and commands other than CONNECT', async () => {
		const server = await startSocksServer(recordingDial([]))
		const authenticated = await Client.open(server.port)
		authenticated.send([0x05, 0x01, 0x02])
		expect([...(await authenticated.take(2))]).toEqual([0x05, 0xff])
		await authenticated.closed

		const bind = await Client.open(server.port)
		bind.send(greeting)
		await bind.take(2)
		bind.send([0x05, 0x02, 0x00, 0x01, 127, 0, 0, 1, 0, 80])
		expect((await bind.take(10))[1]).toBe(SOCKS_REPLY.commandNotSupported)
		await bind.closed
		await server.close()
	})

	it('close drops open connections', async () => {
		const server = await startSocksServer(recordingDial([]))
		const client = await Client.open(server.port)
		client.send(greeting)
		await client.take(2)
		client.send(connectDomain('localhost', 80))
		await client.take(10)
		await server.close()
		await client.closed
		await expect(Client.open(server.port)).rejects.toThrow()
	})

	it('maps connection errors to reply codes', () => {
		expect(socksReplyFor({ code: 'ECONNREFUSED' })).toBe(SOCKS_REPLY.connectionRefused)
		expect(socksReplyFor({ code: 'ENOTFOUND' })).toBe(SOCKS_REPLY.hostUnreachable)
		expect(socksReplyFor({ code: 'EHOSTUNREACH' })).toBe(SOCKS_REPLY.hostUnreachable)
		expect(socksReplyFor({ code: 'ETIMEDOUT' })).toBe(SOCKS_REPLY.ttlExpired)
		expect(socksReplyFor(new Error('anything else'))).toBe(SOCKS_REPLY.generalFailure)
	})
})
