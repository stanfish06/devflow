import { describe, expect, test } from 'vitest'

import { BrowserCommandInputSchema } from '../src/api/browser/command'
import { WatchBrowserInputSchema } from '../src/api/browser/watch'
import { PublishBrowserEventsInputSchema } from '../src/daemon/browser/publish'
import {
	BROWSER_FRAME_MAX_BASE64_CHARS,
	BrowserCommandSchema,
	BrowserEventSchema,
	BrowserHostCommandSchema,
	BrowserStatusSchema,
} from '../src/lib/browser'

const taskId = '0196a7b2-5c1e-7000-8000-00000000a1b2'

describe('browser relay schemas', () => {
	test('a status event carries the task and its status', () => {
		const event = {
			type: 'status',
			taskId,
			status: { state: 'running', url: 'http://localhost:5173/', title: 'Vite App' },
		}
		expect(BrowserEventSchema.parse(event)).toEqual(event)
	})

	test('a stopped status may say why the last start failed', () => {
		expect(BrowserStatusSchema.parse({ state: 'stopped', error: 'Start the agent first' })).toEqual({
			state: 'stopped',
			error: 'Start the agent first',
		})
	})

	test('a frame event carries a JPEG and its size', () => {
		const frame = { type: 'frame', taskId, jpegBase64: '/9j/4AAQ', width: 1280, height: 800, seq: 3 }
		expect(BrowserEventSchema.parse(frame)).toEqual(frame)
	})

	test.each([
		{ type: 'status', taskId, status: { state: 'crashed' } },
		{ type: 'status', taskId: 'not-a-task', status: { state: 'running' } },
		{ type: 'frame', taskId, jpegBase64: '', width: 1280, height: 800, seq: 0 },
		{ type: 'frame', taskId, jpegBase64: 'x', width: 0, height: 800, seq: 0 },
		{ type: 'frame', taskId, jpegBase64: 'x', width: 1280, height: 800, seq: -1 },
		{
			type: 'frame',
			taskId,
			jpegBase64: 'x'.repeat(BROWSER_FRAME_MAX_BASE64_CHARS + 1),
			width: 1,
			height: 1,
			seq: 0,
		},
		{ type: 'cursor', taskId },
	])('rejects malformed events: %#', (event) => {
		expect(BrowserEventSchema.safeParse(event).success).toBe(false)
	})

	test('commands are start and stop for now', () => {
		expect(BrowserCommandSchema.parse({ type: 'start' })).toEqual({ type: 'start' })
		expect(BrowserCommandSchema.parse({ type: 'stop' })).toEqual({ type: 'stop' })
		expect(BrowserCommandSchema.safeParse({ type: 'navigate', url: 'http://localhost' }).success).toBe(false)
	})

	test('a host command names the task it is for', () => {
		expect(BrowserHostCommandSchema.parse({ taskId, command: { type: 'start' } })).toEqual({
			taskId,
			command: { type: 'start' },
		})
		expect(BrowserHostCommandSchema.safeParse({ command: { type: 'start' } }).success).toBe(false)
	})

	test('user inputs take a task id', () => {
		expect(WatchBrowserInputSchema.safeParse({ taskId }).success).toBe(true)
		expect(WatchBrowserInputSchema.safeParse({ taskId: 'nope' }).success).toBe(false)
		expect(BrowserCommandInputSchema.safeParse({ taskId, command: { type: 'stop' } }).success).toBe(true)
	})

	test('a publish batch holds between 1 and 64 events', () => {
		const status = { type: 'status', taskId, status: { state: 'stopped' } } as const
		expect(PublishBrowserEventsInputSchema.safeParse({ events: [] }).success).toBe(false)
		expect(PublishBrowserEventsInputSchema.safeParse({ events: [status] }).success).toBe(true)
		expect(PublishBrowserEventsInputSchema.safeParse({ events: Array(65).fill(status) }).success).toBe(false)
	})
})
