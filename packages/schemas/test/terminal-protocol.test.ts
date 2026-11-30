import { describe, expect, it } from 'vitest'

import {
	decodeChannelFrame,
	encodeChannelFrame,
	parseClientControl,
	parseHostControl,
	parseServerControl,
	TERMINAL_CHANNEL_ID_BYTES,
} from '../src/zod/terminal/protocol'

const id = '0123456789abcdef0123456789abcdef'
// This package has no DOM or Node typings, so no TextEncoder: these payloads are ASCII.
const ascii = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0))
const text = (bytes: Uint8Array | undefined) => String.fromCharCode(...(bytes ?? []))
const taskId = '0193a3d9-0000-7000-8000-000000000001'
const sessionId = '0193a3d9-0000-7000-8000-000000000002'

describe('channel frames', () => {
	it('round-trips the channel id and payload', () => {
		const payload = ascii('ls -la\r')
		const frame = encodeChannelFrame(id, payload)
		expect(frame.length).toBe(TERMINAL_CHANNEL_ID_BYTES + payload.length)
		expect(frame[0]).toBe(0x01)
		expect(frame[15]).toBe(0xef)
		const decoded = decodeChannelFrame(frame)
		expect(decoded?.id).toBe(id)
		expect(text(decoded?.bytes)).toBe('ls -la\r')
	})

	it('carries an empty payload and arbitrary bytes', () => {
		expect(decodeChannelFrame(encodeChannelFrame(id, new Uint8Array()))).toEqual({ id, bytes: new Uint8Array() })
		const bytes = Uint8Array.from({ length: 256 }, (_, index) => index)
		expect(decodeChannelFrame(encodeChannelFrame(id, bytes))?.bytes).toEqual(bytes)
	})

	it('rejects a frame too short to hold an id, and refuses to encode a malformed id', () => {
		expect(decodeChannelFrame(new Uint8Array(15))).toBeNull()
		expect(() => encodeChannelFrame('not-an-id', new Uint8Array())).toThrow()
		expect(() => encodeChannelFrame(id.toUpperCase(), new Uint8Array())).toThrow()
	})
})

describe('control frames', () => {
	it('parses client controls', () => {
		expect(parseClientControl('{"t":"resize","cols":120,"rows":40}')).toEqual({ t: 'resize', cols: 120, rows: 40 })
		expect(parseClientControl('{"t":"close"}')).toEqual({ t: 'close' })
		expect(parseClientControl('{"t":"restart"}')).toEqual({ t: 'restart' })
	})

	it('parses server controls', () => {
		expect(parseServerControl(JSON.stringify({ t: 'opened', kind: 'none', cwd: '/w', target: 'host' }))).toEqual({
			t: 'opened',
			kind: 'none',
			cwd: '/w',
			target: 'host',
		})
		expect(parseServerControl(JSON.stringify({ t: 'attach', kind: 'none', cwd: '/w', target: 'host' }))).toEqual({
			t: 'attach',
			kind: 'none',
			cwd: '/w',
			target: 'host',
		})
		const starting = { t: 'starting', detail: 'Starting VM devflow-task-0123456789ab…' }
		expect(parseServerControl(JSON.stringify(starting))).toEqual(starting)
		expect(parseServerControl(JSON.stringify({ t: 'starting' }))).toBeNull()
		expect(parseServerControl(JSON.stringify({ t: 'exited', code: null, reason: 'host offline' }))).toEqual({
			t: 'exited',
			code: null,
			reason: 'host offline',
		})
	})

	it('parses host controls in both directions', () => {
		const open = { t: 'open', id, taskId, sessionId, userId: 'user', cols: 80, rows: 24 }
		expect(parseHostControl(JSON.stringify(open))).toEqual(open)
		expect(parseHostControl(JSON.stringify({ ...open, attachOnly: true }))).toEqual({ ...open, attachOnly: true })
		expect(parseHostControl(JSON.stringify({ t: 'detach', id }))).toEqual({ t: 'detach', id })
		expect(parseHostControl(JSON.stringify({ t: 'restart', id }))).toEqual({ t: 'restart', id })
		const attach = { t: 'attach', id, kind: 'none', cwd: '/w', target: 'host' }
		expect(parseHostControl(JSON.stringify(attach))).toEqual(attach)
		const starting = { t: 'starting', id, detail: 'Starting VM devflow-shared…' }
		expect(parseHostControl(JSON.stringify(starting))).toEqual(starting)
		expect(parseHostControl(JSON.stringify({ t: 'exited', id, code: 0, reason: 'shell exited' }))).toEqual({
			t: 'exited',
			id,
			code: 0,
			reason: 'shell exited',
		})
	})

	it('rejects unknown frames, unknown fields, bad sizes and non-JSON', () => {
		expect(parseClientControl('{"t":"attach"}')).toBeNull()
		expect(parseClientControl('{"t":"restart","id":"x"}')).toBeNull()
		expect(parseClientControl('{"t":"close","extra":1}')).toBeNull()
		expect(parseClientControl('{"t":"resize","cols":0,"rows":24}')).toBeNull()
		expect(parseClientControl('{"t":"resize","cols":80.5,"rows":24}')).toBeNull()
		expect(parseClientControl('{"t":"resize","cols":80,"rows":100000}')).toBeNull()
		expect(parseClientControl('not json')).toBeNull()
		expect(parseServerControl(JSON.stringify({ t: 'opened', kind: 'cloud', cwd: '/w', target: 'host' }))).toBeNull()
		expect(parseServerControl(JSON.stringify({ t: 'opened', kind: 'none', cwd: '/w', target: 'moon' }))).toBeNull()
		expect(
			parseHostControl(JSON.stringify({ t: 'open', id, taskId: 'x', sessionId, userId: 'u', cols: 1, rows: 1 })),
		).toBeNull()
		expect(parseHostControl(JSON.stringify({ t: 'close', id: 'short' }))).toBeNull()
		expect(parseHostControl('[]')).toBeNull()
	})
})
