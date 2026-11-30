import type { ServerControl } from '@devflow/schemas/zod/terminal/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	type connectTerminal,
	openTerminalSession,
	type TerminalConnectionHandlers,
	type TerminalSessionHandlers,
	type TerminalSocketTarget,
	terminalSocketUrl,
} from './connection'

const opened: ServerControl = { t: 'opened', kind: 'none', cwd: '/w', target: 'host' }
const attach: ServerControl = { t: 'attach', kind: 'none', cwd: '/w', target: 'host' }

/** A stand-in for the socket: records each attempt and lets the test play the relay. */
function fakeSockets() {
	const attempts: Array<{
		target: TerminalSocketTarget
		token: string
		handlers: TerminalConnectionHandlers
		calls: string[]
	}> = []
	const connect: typeof connectTerminal = (target, token, handlers) => {
		const calls: string[] = []
		attempts.push({ target, token, handlers, calls })
		return {
			send: (bytes) => calls.push(`send:${new TextDecoder().decode(bytes)}`),
			resize: (cols, rows) => calls.push(`resize:${cols}x${rows}`),
			restart: () => calls.push('restart'),
			end: () => calls.push('end'),
			detach: () => calls.push('detach'),
		}
	}
	return { attempts, connect }
}

function setup() {
	const sockets = fakeSockets()
	const events: string[] = []
	const handlers: TerminalSessionHandlers = {
		onBytes: (bytes) => events.push(`bytes:${new TextDecoder().decode(bytes)}`),
		onStarting: (detail) => events.push(`starting:${detail}`),
		onOpen: (control) => events.push(control.t),
		onReconnecting: (attempt) => events.push(`reconnecting:${attempt}`),
		onExited: (reason) => events.push(`exited:${reason}`),
	}
	let token = 0
	const size = { cols: 80, rows: 24 }
	const session = openTerminalSession({
		target: () => ({ syncOrigin: 'https://sync.test', taskId: 'task', sessionId: 'session', ...size }),
		token: async () => `token-${++token}`,
		handlers,
		retry: { minMs: 1_000, maxMs: 4_000, attempts: 3 },
		connect: sockets.connect,
	})
	/** The index-th socket, once its token has resolved (microtasks only: no timer moves). */
	const attempt = async (index: number) => {
		for (let tick = 0; tick < 10 && !sockets.attempts[index]; tick++) await Promise.resolve()
		const found = sockets.attempts[index]
		if (!found) throw new Error(`no connection attempt ${index}`)
		return found
	}
	return { session, events, attempt, attempts: sockets.attempts, size }
}

beforeEach(() => {
	vi.useFakeTimers()
})
afterEach(() => {
	vi.useRealTimers()
})

describe('terminalSocketUrl', () => {
	it('asks to reattach only when told to', () => {
		const target = { syncOrigin: 'https://sync.test/', taskId: 't', sessionId: 's', cols: 80, rows: 24 }
		expect(terminalSocketUrl(target)).toBe('wss://sync.test/terminals/connect?taskId=t&sessionId=s&cols=80&rows=24')
		expect(terminalSocketUrl({ ...target, attachOnly: true })).toMatch(/&attach=only$/)
	})
})

describe('openTerminalSession', () => {
	it('opens a shell, then passes bytes, input and resizes through', async () => {
		const { session, events, attempt } = setup()
		const first = await attempt(0)
		expect(first.target.attachOnly).toBe(false)
		expect(first.token).toBe('token-1')
		first.handlers.onControl(opened)
		first.handlers.onBytes(new TextEncoder().encode('$ '))
		session.send(new TextEncoder().encode('ls\r'))
		session.resize(100, 30)
		session.restart()
		expect(events).toEqual(['opened', 'bytes:$ '])
		expect(first.calls).toEqual(['send:ls\r', 'resize:100x30', 'restart'])
	})

	it('reports a starting sandbox, and reattaches only to it after a drop', async () => {
		const { events, attempt } = setup()
		const first = await attempt(0)
		first.handlers.onControl({ t: 'starting', detail: 'Starting VM devflow-shared…' })
		first.handlers.onClose({ code: 1006, reason: '' })
		expect(events).toEqual(['starting:Starting VM devflow-shared…', 'reconnecting:1'])
		await vi.advanceTimersByTimeAsync(1_000)
		const second = await attempt(1)
		expect(second.target.attachOnly).toBe(true)
		second.handlers.onControl(opened)
		expect(events.at(-1)).toBe('opened')
	})

	it('reconnects with backoff after a drop and reattaches only, at the current size', async () => {
		const { events, attempt, size } = setup()
		const first = await attempt(0)
		first.handlers.onControl(opened)
		first.handlers.onClose({ code: 1006, reason: '' })
		expect(events.at(-1)).toBe('reconnecting:1')

		size.cols = 132
		await vi.advanceTimersByTimeAsync(999)
		expect(events).not.toContain('attach')
		await vi.advanceTimersByTimeAsync(1)
		const second = await attempt(1)
		expect(second.target).toMatchObject({ attachOnly: true, cols: 132 })
		expect(second.token).toBe('token-2')
		second.handlers.onControl(attach)
		second.handlers.onBytes(new TextEncoder().encode('replayed'))
		expect(events.slice(-2)).toEqual(['attach', 'bytes:replayed'])
	})

	it('treats host offline as a drop worth waiting out, doubling the delay each time', async () => {
		const { events, attempt, attempts } = setup()
		const first = await attempt(0)
		first.handlers.onControl(opened)
		first.handlers.onControl({ t: 'exited', code: null, reason: 'host offline' })
		first.handlers.onClose({ code: 1000, reason: 'host offline' })
		expect(events.filter((event) => event.startsWith('reconnecting'))).toEqual(['reconnecting:1'])

		await vi.advanceTimersByTimeAsync(1_000)
		;(await attempt(1)).handlers.onControl({ t: 'exited', code: null, reason: 'host offline' })
		await vi.advanceTimersByTimeAsync(1_999)
		expect(attempts).toHaveLength(2)
		await vi.advanceTimersByTimeAsync(1)
		;(await attempt(2)).handlers.onControl({ t: 'exited', code: null, reason: 'host offline' })
		await vi.advanceTimersByTimeAsync(4_000)
		// Out of attempts.
		;(await attempt(3)).handlers.onControl({ t: 'exited', code: null, reason: 'host offline' })
		expect(events.at(-1)).toBe('exited:host offline')
		await vi.advanceTimersByTimeAsync(60_000)
		expect(attempts).toHaveLength(4)
	})

	it('shows a shell that ended while disconnected as ended', async () => {
		const { events, attempt } = setup()
		const first = await attempt(0)
		first.handlers.onControl(opened)
		first.handlers.onClose({ code: 1006, reason: '' })
		await vi.advanceTimersByTimeAsync(1_000)
		const second = await attempt(1)
		second.handlers.onControl({ t: 'exited', code: null, reason: 'terminal ended' })
		second.handlers.onClose({ code: 1000, reason: 'exited' })
		expect(events.at(-1)).toBe('exited:terminal ended')
	})

	it('does not retry a first connection that never reached a shell', async () => {
		const { events, attempt, attempts } = setup()
		;(await attempt(0)).handlers.onClose({ code: 1006, reason: '' })
		expect(events).toEqual(['exited:disconnected'])
		await vi.advanceTimersByTimeAsync(60_000)
		expect(attempts).toHaveLength(1)
	})

	it('does not reconnect after the shell exits, until asked; then it may start a new one', async () => {
		const { session, events, attempt, attempts } = setup()
		const first = await attempt(0)
		first.handlers.onControl(opened)
		first.handlers.onControl({ t: 'exited', code: 0, reason: 'shell exited' })
		first.handlers.onClose({ code: 1000, reason: 'exited' })
		await vi.advanceTimersByTimeAsync(60_000)
		expect(attempts).toHaveLength(1)
		expect(events.at(-1)).toBe('exited:shell exited')

		session.reconnect()
		const second = await attempt(1)
		expect(second.target.attachOnly).toBe(false)
	})

	it('ends the shell on end(), and only detaches on dispose()', async () => {
		const ending = setup()
		const first = await ending.attempt(0)
		first.handlers.onControl(opened)
		ending.session.end()
		expect(first.calls).toEqual(['end'])
		expect(ending.events.at(-1)).toBe('exited:closed')
		// The relay's own answer to the close changes nothing.
		first.handlers.onControl({ t: 'exited', code: null, reason: 'closed' })
		first.handlers.onClose({ code: 1000, reason: 'closed' })
		expect(ending.events.filter((event) => event.startsWith('exited'))).toHaveLength(1)

		const leaving = setup()
		const other = await leaving.attempt(0)
		other.handlers.onControl(opened)
		leaving.session.dispose()
		expect(other.calls).toEqual(['detach'])
		other.handlers.onClose({ code: 1000, reason: '' })
		await vi.advanceTimersByTimeAsync(60_000)
		expect(leaving.events).toEqual(['opened'])
		expect(leaving.attempts).toHaveLength(1)
	})

	it('stops a pending reconnect when disposed', async () => {
		const { session, attempt, attempts } = setup()
		const first = await attempt(0)
		first.handlers.onControl(opened)
		first.handlers.onClose({ code: 1006, reason: '' })
		session.dispose()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(attempts).toHaveLength(1)
	})
})
