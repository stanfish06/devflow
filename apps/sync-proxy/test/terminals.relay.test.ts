import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import {
	decodeChannelFrame,
	encodeChannelFrame,
	type HostControl,
	parseHostControl,
	parseServerControl,
	type ServerControl,
	TERMINAL_BEARER_PREFIX,
	TERMINAL_SUBPROTOCOL,
} from '@devflow/schemas/zod/terminal/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type RawData, WebSocket } from 'ws'

import type { TerminalAuthorization, TerminalAuthorizer } from '../src/terminals/authorize'
import { attachTerminalRelay, type TerminalRelay } from '../src/terminals/relay'

const HOST = 'host-1'
const USER = 'user-1'
const TASK = '0193a3d9-0000-7000-8000-000000000001'
const SESSION = '0193a3d9-0000-7000-8000-000000000002'
const DAEMON_TOKEN = 'daemon-token'
const USER_TOKEN = 'user.jwt.token'

/** Messages a socket received, split by frame type, with a way to wait for the next one. */
function record(socket: WebSocket) {
	const texts: string[] = []
	const binaries: Uint8Array[] = []
	const waiters: Array<() => void> = []
	socket.on('message', (data: RawData, isBinary: boolean) => {
		const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
		if (isBinary) binaries.push(new Uint8Array(bytes))
		else texts.push(bytes.toString('utf8'))
		for (const wake of waiters.splice(0)) wake()
	})
	const until = async <A>(read: () => A | undefined): Promise<A> => {
		for (;;) {
			const value = read()
			if (value !== undefined) return value
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('timed out waiting for a message')), 2_000)
				waiters.push(() => {
					clearTimeout(timer)
					resolve()
				})
			})
		}
	}
	return { texts, binaries, until }
}

type Inbox = ReturnType<typeof record>

/** The first host control of type `t` the daemon received. */
const hostMessage = <T extends HostControl['t']>(inbox: Inbox, t: T) =>
	inbox.until(() =>
		inbox.texts
			.map(parseHostControl)
			.find((message): message is Extract<HostControl, { t: T }> => message?.t === t),
	)

/** The first server control the client received. */
const serverMessage = (inbox: Inbox) =>
	inbox.until(() => inbox.texts.map(parseServerControl).find((message): message is ServerControl => message !== null))

const closed = (socket: WebSocket) =>
	new Promise<{ code: number; reason: string }>((resolve) =>
		socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
	)

describe('terminal relay', () => {
	let server: Server
	let relay: TerminalRelay
	let origin: string
	let authorization: TerminalAuthorization
	const sockets: WebSocket[] = []

	const authorizer: TerminalAuthorizer = {
		authorizeTerminal: async ({ token }) => (token === USER_TOKEN ? authorization : { ok: false, status: 401 }),
		authorizeDaemon: async (header) =>
			header === DAEMON_TOKEN ? { hostId: HOST, userId: USER, organizationId: 'org', createdAt: 0 } : null,
	}

	const open = (socket: WebSocket) => {
		sockets.push(socket)
		return new Promise<WebSocket>((resolve, reject) => {
			socket.once('open', () => resolve(socket))
			socket.once('error', reject)
		})
	}
	const connectDaemon = () =>
		open(new WebSocket(`${origin}/terminals/daemon`, { headers: { 'x-daemon-authorization': DAEMON_TOKEN } }))
	const clientUrl = `/terminals/connect?taskId=${TASK}&sessionId=${SESSION}&cols=100&rows=30`
	const connectClient = (protocols = [TERMINAL_SUBPROTOCOL, `${TERMINAL_BEARER_PREFIX}${USER_TOKEN}`]) =>
		open(new WebSocket(`${origin}${clientUrl}`, protocols))
	/** The status an upgrade is refused with. */
	const refusal = (url: string, protocols: string[], headers: Record<string, string> = {}) =>
		new Promise<number>((resolve, reject) => {
			const socket = new WebSocket(`${origin}${url}`, protocols, { headers })
			sockets.push(socket)
			socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
			socket.once('open', () => reject(new Error('upgrade was accepted')))
			socket.once('error', () => undefined)
		})

	beforeEach(async () => {
		authorization = { ok: true, userId: USER, hostId: HOST }
		server = createServer((_request, response) => response.end())
		relay = attachTerminalRelay(server, authorizer)
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		origin = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
	})

	afterEach(async () => {
		for (const socket of sockets.splice(0)) socket.terminate()
		relay.close()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})

	it('round-trips bytes and control frames between the client and the daemon', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		expect(client.protocol).toBe(TERMINAL_SUBPROTOCOL)
		const clientInbox = record(client)

		const opening = await hostMessage(daemonInbox, 'open')
		expect(opening).toMatchObject({
			t: 'open',
			taskId: TASK,
			sessionId: SESSION,
			userId: USER,
			cols: 100,
			rows: 30,
		})
		const { id } = opening

		const opened: HostControl = { t: 'opened', id, kind: 'none', cwd: '/work/tree', target: 'host' }
		daemon.send(JSON.stringify(opened))
		const openedOnClient = await serverMessage(clientInbox)
		expect(openedOnClient).toEqual({ t: 'opened', kind: 'none', cwd: '/work/tree', target: 'host' })

		client.send(new TextEncoder().encode('pwd\r'), { binary: true })
		const input = await daemonInbox.until(() => daemonInbox.binaries[0])
		expect(decodeChannelFrame(input)?.id).toBe(id)
		expect(new TextDecoder().decode(decodeChannelFrame(input)?.bytes)).toBe('pwd\r')

		daemon.send(encodeChannelFrame(id, new TextEncoder().encode('/work/tree\r\n')), { binary: true })
		const output = await clientInbox.until(() => clientInbox.binaries[0])
		expect(new TextDecoder().decode(output)).toBe('/work/tree\r\n')

		client.send(JSON.stringify({ t: 'resize', cols: 120, rows: 40 }))
		const resize = await hostMessage(daemonInbox, 'resize')
		expect(resize).toEqual({ t: 'resize', id, cols: 120, rows: 40 })

		const clientClosed = closed(client)
		daemon.send(JSON.stringify({ t: 'exited', id, code: 0, reason: 'shell exited' } satisfies HostControl))
		const exited = await clientInbox.until(() =>
			clientInbox.texts.map(parseServerControl).find((message) => message?.t === 'exited'),
		)
		expect(exited).toEqual({ t: 'exited', code: 0, reason: 'shell exited' })
		expect((await clientClosed).code).toBe(1000)
	})

	it('detaches, not closes, when the client goes away', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		const opening = await hostMessage(daemonInbox, 'open')
		expect(opening).not.toHaveProperty('attachOnly')
		client.close()
		const detach = await hostMessage(daemonInbox, 'detach')
		expect(detach).toEqual({ t: 'detach', id: opening.id })
		expect(daemonInbox.texts.map(parseHostControl).some((message) => message?.t === 'close')).toBe(false)
	})

	it('closes the shell when the client asks, and tells the client', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		const clientInbox = record(client)
		const opening = await hostMessage(daemonInbox, 'open')
		const clientClosed = closed(client)
		client.send(JSON.stringify({ t: 'close' }))
		expect(await hostMessage(daemonInbox, 'close')).toEqual({ t: 'close', id: opening.id })
		expect(await serverMessage(clientInbox)).toEqual({ t: 'exited', code: null, reason: 'closed' })
		expect((await clientClosed).code).toBe(1000)
		// The socket's own close doesn't detach a channel that is already gone.
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(daemonInbox.texts.map(parseHostControl).some((message) => message?.t === 'detach')).toBe(false)
	})

	it('forwards restart to the daemon and a reattach to the client', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		const clientInbox = record(client)
		const { id } = await hostMessage(daemonInbox, 'open')
		client.send(JSON.stringify({ t: 'restart' }))
		expect(await hostMessage(daemonInbox, 'restart')).toEqual({ t: 'restart', id })

		daemon.send(JSON.stringify({ t: 'attach', id, kind: 'none', cwd: '/w', target: 'host' } satisfies HostControl))
		expect(await serverMessage(clientInbox)).toEqual({ t: 'attach', kind: 'none', cwd: '/w', target: 'host' })
	})

	it('passes a starting sandbox through to the client before the shell opens', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		const clientInbox = record(client)
		const { id } = await hostMessage(daemonInbox, 'open')
		daemon.send(JSON.stringify({ t: 'starting', id, detail: 'Starting VM devflow-shared…' } satisfies HostControl))
		expect(await serverMessage(clientInbox)).toEqual({ t: 'starting', detail: 'Starting VM devflow-shared…' })
		daemon.send(
			JSON.stringify({ t: 'opened', id, kind: 'vm-shared', cwd: '/w', target: 'vm' } satisfies HostControl),
		)
		const opened = await clientInbox.until(() =>
			clientInbox.texts.map(parseServerControl).find((message) => message?.t === 'opened'),
		)
		expect(opened).toEqual({ t: 'opened', kind: 'vm-shared', cwd: '/w', target: 'vm' })
	})

	it('asks the daemon to reattach only, for a client reconnecting with attach=only', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		await open(
			new WebSocket(`${origin}${clientUrl}&attach=only`, [
				TERMINAL_SUBPROTOCOL,
				`${TERMINAL_BEARER_PREFIX}${USER_TOKEN}`,
			]),
		)
		expect(await hostMessage(daemonInbox, 'open')).toMatchObject({ t: 'open', attachOnly: true })
	})

	it('drops frames for a channel another daemon owns', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		const clientInbox = record(client)
		await hostMessage(daemonInbox, 'open')
		daemon.send(encodeChannelFrame('ffffffffffffffffffffffffffffffff', new TextEncoder().encode('stray')), {
			binary: true,
		})
		client.send(JSON.stringify({ t: 'resize', cols: 90, rows: 20 }))
		await hostMessage(daemonInbox, 'resize')
		expect(clientInbox.binaries).toHaveLength(0)
	})

	it('refuses a client without a bearer subprotocol with 401', async () => {
		await connectDaemon()
		await expect(refusal(clientUrl, [TERMINAL_SUBPROTOCOL])).resolves.toBe(401)
	})

	it('refuses a client the authorizer rejects with its status', async () => {
		authorization = { ok: false, status: 403 }
		await expect(
			refusal(clientUrl, [TERMINAL_SUBPROTOCOL, `${TERMINAL_BEARER_PREFIX}${USER_TOKEN}`]),
		).resolves.toBe(403)
	})

	it('refuses a daemon without a valid token with 401', async () => {
		await expect(refusal('/terminals/daemon', [], { 'x-daemon-authorization': 'forged' })).resolves.toBe(401)
	})

	it('answers host offline when no daemon socket is connected', async () => {
		// The answer follows the handshake at once, so listen before the socket opens.
		const socket = new WebSocket(`${origin}${clientUrl}`, [
			TERMINAL_SUBPROTOCOL,
			`${TERMINAL_BEARER_PREFIX}${USER_TOKEN}`,
		])
		const inbox = record(socket)
		const clientClosed = closed(socket)
		const client = await open(socket)
		expect(client.protocol).toBe(TERMINAL_SUBPROTOCOL)
		const exited = await serverMessage(inbox)
		expect(exited).toEqual({ t: 'exited', code: null, reason: 'host offline' })
		expect((await clientClosed).reason).toBe('host offline')
	})

	it('ends open terminals with host offline when their daemon drops', async () => {
		const daemon = await connectDaemon()
		const daemonInbox = record(daemon)
		const client = await connectClient()
		const inbox = record(client)
		await hostMessage(daemonInbox, 'open')
		const clientClosed = closed(client)
		daemon.close()
		const exited = await serverMessage(inbox)
		expect(exited).toEqual({ t: 'exited', code: null, reason: 'host offline' })
		expect((await clientClosed).reason).toBe('host offline')
	})

	it('destroys upgrades for any other path', async () => {
		const socket = new WebSocket(`${origin}/v1/sessions`)
		sockets.push(socket)
		await expect(
			new Promise((resolve, reject) => {
				socket.once('open', () => reject(new Error('upgrade was accepted')))
				socket.once('error', resolve)
			}),
		).resolves.toBeInstanceOf(Error)
	})
})
