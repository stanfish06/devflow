import { describe, expect, test } from 'vitest'

import { BrowserCommandInputSchema } from '../src/api/browser/command'
import { WatchBrowserInputSchema } from '../src/api/browser/watch'
import { BrowserCommandsInputSchema } from '../src/daemon/browser/commands'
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

	test('a crashed status says why, and a watched status whether the host is online', () => {
		const crashed = { state: 'crashed', error: 'Chromium exited unexpectedly.', hostOnline: true }
		expect(BrowserStatusSchema.parse(crashed)).toEqual(crashed)
		expect(BrowserStatusSchema.parse({ state: 'running', hostOnline: false })).toEqual({
			state: 'running',
			hostOnline: false,
		})
	})

	test('a frame event carries a JPEG and its size', () => {
		const frame = { type: 'frame', taskId, jpegBase64: '/9j/4AAQ', width: 1280, height: 800, seq: 3 }
		expect(BrowserEventSchema.parse(frame)).toEqual(frame)
	})

	test.each([
		{ type: 'status', taskId, status: { state: 'paused' } },
		{ type: 'status', taskId, status: { state: 'running', hostOnline: 'yes' } },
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

	test('a running status says who drives the browser', () => {
		for (const driver of [{ kind: 'idle' }, { kind: 'agent', agent: 'codex' }, { kind: 'user' }]) {
			expect(BrowserStatusSchema.parse({ state: 'running', driver })).toEqual({ state: 'running', driver })
		}
		expect(BrowserStatusSchema.safeParse({ state: 'running', driver: { kind: 'agent' } }).success).toBe(false)
		expect(
			BrowserStatusSchema.safeParse({ state: 'running', driver: { kind: 'agent', agent: 'gpt' } }).success,
		).toBe(false)
	})

	test("a running status counts the page's console errors and failed requests", () => {
		const diagnostics = { consoleErrors: 2, failedRequests: 1 }
		expect(BrowserStatusSchema.parse({ state: 'running', diagnostics })).toEqual({ state: 'running', diagnostics })
		expect(
			BrowserStatusSchema.safeParse({ state: 'running', diagnostics: { consoleErrors: -1, failedRequests: 0 } })
				.success,
		).toBe(false)
		expect(
			BrowserStatusSchema.safeParse({ state: 'running', diagnostics: { consoleErrors: 1.5, failedRequests: 0 } })
				.success,
		).toBe(false)
	})

	test.each([
		{ type: 'start' },
		{ type: 'stop' },
		{ type: 'restart' },
		{ type: 'navigate', url: 'http://localhost:5173/signup' },
		{ type: 'back' },
		{ type: 'forward' },
		{ type: 'reload' },
		{ type: 'take-control' },
		{ type: 'release-control' },
		{
			type: 'input',
			events: [
				{ type: 'mouse', action: 'down', x: 10.5, y: 20, button: 'left', clickCount: 1, modifiers: 0 },
				{ type: 'mouse', action: 'move', x: 11, y: 21, modifiers: 8 },
				{ type: 'wheel', x: 10, y: 20, deltaX: 0, deltaY: 120, modifiers: 0 },
				{ type: 'key', action: 'down', key: 'Enter', modifiers: 2 },
				{ type: 'text', text: 'pasted' },
			],
		},
	])('accepts the $type command', (command) => {
		expect(BrowserCommandSchema.parse(command)).toEqual(command)
	})

	test.each([
		{ type: 'navigate', url: '' },
		{ type: 'input', events: [] },
		{ type: 'input', events: Array(65).fill({ type: 'text', text: 'x' }) },
		{ type: 'input', events: [{ type: 'mouse', action: 'click', x: 0, y: 0, modifiers: 0 }] },
		{ type: 'input', events: [{ type: 'mouse', action: 'move', x: Number.NaN, y: 0, modifiers: 0 }] },
		{ type: 'input', events: [{ type: 'key', action: 'down', key: 'a', modifiers: 16 }] },
		{ type: 'input', events: [{ type: 'key', action: 'down', key: '', modifiers: 0 }] },
		{ type: 'scroll' },
	])('rejects malformed commands: %#', (command) => {
		expect(BrowserCommandSchema.safeParse(command).success).toBe(false)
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

	test("a daemon's command stream names the task browsers it still runs", () => {
		expect(BrowserCommandsInputSchema.parse(undefined)).toBeUndefined()
		expect(BrowserCommandsInputSchema.parse({})).toEqual({})
		expect(BrowserCommandsInputSchema.parse({ liveTaskIds: [taskId] })).toEqual({ liveTaskIds: [taskId] })
		expect(BrowserCommandsInputSchema.safeParse({ liveTaskIds: ['nope'] }).success).toBe(false)
		expect(BrowserCommandsInputSchema.safeParse({ liveTaskIds: Array(257).fill(taskId) }).success).toBe(false)
	})

	test('a publish batch holds between 1 and 64 events', () => {
		const status = { type: 'status', taskId, status: { state: 'stopped' } } as const
		expect(PublishBrowserEventsInputSchema.safeParse({ events: [] }).success).toBe(false)
		expect(PublishBrowserEventsInputSchema.safeParse({ events: [status] }).success).toBe(true)
		expect(PublishBrowserEventsInputSchema.safeParse({ events: Array(65).fill(status) }).success).toBe(false)
	})
})
