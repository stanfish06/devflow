import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetTaskBrowserFeeds } from '@/minimalist/lib/browser'

import { BrowserPanel } from './BrowserPanel'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'

/** The API's side of `browser.watch`: an event stream the test pushes to. */
class EventStream implements AsyncIterableIterator<BrowserEvent> {
	private readonly queued: BrowserEvent[] = []
	private waiting: ((result: IteratorResult<BrowserEvent>) => void) | null = null
	private closed = false

	push(event: BrowserEvent) {
		if (this.waiting) {
			const resolve = this.waiting
			this.waiting = null
			resolve({ done: false, value: event })
		} else this.queued.push(event)
	}

	end() {
		this.closed = true
		this.waiting?.({ done: true, value: undefined })
		this.waiting = null
	}

	next(): Promise<IteratorResult<BrowserEvent>> {
		const value = this.queued.shift()
		if (value) return Promise.resolve({ done: false, value })
		if (this.closed) return Promise.resolve({ done: true, value: undefined })
		return new Promise((resolve) => {
			this.waiting = resolve
		})
	}

	return(): Promise<IteratorResult<BrowserEvent>> {
		this.end()
		return Promise.resolve({ done: true, value: undefined })
	}

	[Symbol.asyncIterator]() {
		return this
	}
}

const { api } = vi.hoisted(() => {
	const api = {
		streams: [] as EventStream[],
		watch: vi.fn(),
		command: vi.fn(),
		// Stable across renders, as useApi's memoized client is.
		client: {} as unknown,
	}
	api.client = { browser: { watch: api.watch, command: api.command } }
	return { api }
})
vi.mock('@/orpc/client', () => ({ useApi: () => ({ client: api.client }) }))

const drawImage = vi.fn()

beforeEach(() => {
	api.streams = []
	api.watch.mockReset().mockImplementation(async () => {
		const stream = new EventStream()
		api.streams.push(stream)
		return stream
	})
	api.command.mockReset().mockResolvedValue({ delivered: true })
	drawImage.mockReset()
	vi.stubGlobal(
		'createImageBitmap',
		vi.fn(async () => ({ width: 1280, height: 800, close: vi.fn() })),
	)
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
		() => ({ drawImage }) as unknown as CanvasRenderingContext2D,
	)
})
afterEach(() => {
	cleanup()
	resetTaskBrowserFeeds()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

const stream = () => {
	const current = api.streams.at(-1)
	if (!current) throw new Error('no watch')
	return current
}
const emit = (event: BrowserEvent) => act(async () => stream().push(event))
const status = (value: Extract<BrowserEvent, { type: 'status' }>['status']): BrowserEvent => ({
	type: 'status',
	taskId: TASK_ID,
	status: value,
})
const frame = (seq: number, jpegBase64 = '/9j/AA=='): BrowserEvent => ({
	type: 'frame',
	taskId: TASK_ID,
	jpegBase64,
	width: 1280,
	height: 800,
	seq,
})

describe('BrowserPanel', () => {
	it('watches the task and shows the off state with a Start button that sends start', async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		expect(screen.getByRole('status')).toHaveTextContent('Connecting…')
		await waitFor(() => expect(api.watch).toHaveBeenCalledOnce())
		expect(api.watch.mock.calls[0]?.[0]).toEqual({ taskId: TASK_ID })

		await emit(status({ state: 'stopped' }))
		expect(screen.getByRole('heading', { name: 'Browser is off' })).toBeVisible()
		expect(screen.getByRole('status')).toHaveTextContent('Off')

		fireEvent.click(screen.getByRole('button', { name: 'Start browser' }))
		await waitFor(() => expect(api.command).toHaveBeenCalledWith({ taskId: TASK_ID, command: { type: 'start' } }))
	})

	it('says so when no daemon took the start', async () => {
		api.command.mockResolvedValue({ delivered: false })
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'stopped' }))
		fireEvent.click(screen.getByRole('button', { name: 'Start browser' }))
		expect(await screen.findByRole('alert')).toHaveTextContent("devflow isn't running on the machine")
	})

	it('shows why the last start failed', async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'stopped', error: 'Start the agent in this task first.' }))
		expect(screen.getByRole('alert')).toHaveTextContent('Start the agent in this task first.')
	})

	it('shows the starting state, then the running page and its URL, drawing each new frame', async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'starting' }))
		expect(screen.getByRole('heading', { name: 'Starting the browser…' })).toBeVisible()
		expect(screen.getByRole('status')).toHaveTextContent('Starting…')

		await emit(status({ state: 'running', url: 'http://localhost:5173/signup', title: 'Sign up' }))
		expect(screen.getByRole('status')).toHaveTextContent('Running')
		expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('http://localhost:5173/signup')
		const canvas = screen.getByRole('img', { name: 'Live view of Sign up' })

		await emit(frame(0))
		await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1))
		expect(canvas).toHaveAttribute('width', '1280')
		expect(canvas).toHaveAttribute('height', '800')
		expect(await screen.findByText('1280×800')).toBeVisible()

		// A frame older than the one drawn is dropped.
		await emit(frame(2))
		await emit(frame(1))
		await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(2))
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(drawImage).toHaveBeenCalledTimes(2)
	})

	it('stops the browser from the toolbar', async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'running', url: 'about:blank' }))
		fireEvent.click(screen.getByRole('button', { name: 'Stop browser' }))
		await waitFor(() => expect(api.command).toHaveBeenCalledWith({ taskId: TASK_ID, command: { type: 'stop' } }))

		await emit(status({ state: 'stopped' }))
		expect(screen.getByRole('heading', { name: 'Browser is off' })).toBeVisible()
		expect(screen.queryByRole('button', { name: 'Stop browser' })).toBeNull()
	})

	it('shows a crashed browser with its reason and a Restart button that sends restart', async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'running', url: 'http://localhost:5173/' }))
		await emit(status({ state: 'crashed', error: 'Chromium exited unexpectedly.' }))
		expect(screen.getByRole('heading', { name: 'The browser crashed' })).toBeVisible()
		expect(screen.getByRole('status')).toHaveTextContent('Crashed')
		expect(screen.getByRole('alert')).toHaveTextContent('Chromium exited unexpectedly.')
		expect(screen.queryByRole('img', { name: /Live view/ })).toBeNull()
		expect(screen.queryByRole('button', { name: 'Start browser' })).toBeNull()

		fireEvent.click(screen.getByRole('button', { name: 'Restart browser' }))
		await waitFor(() => expect(api.command).toHaveBeenCalledWith({ taskId: TASK_ID, command: { type: 'restart' } }))
	})

	it('restarts a running browser from the toolbar', async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'running', url: 'http://localhost:5173/' }))
		fireEvent.click(screen.getByRole('button', { name: 'Restart browser' }))
		await waitFor(() => expect(api.command).toHaveBeenCalledWith({ taskId: TASK_ID, command: { type: 'restart' } }))
	})

	it("says the browser's machine is offline instead of showing the last page", async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'running', url: 'http://localhost:5173/', hostOnline: false }))
		expect(screen.getByRole('heading', { name: "The browser's machine is offline" })).toBeVisible()
		expect(screen.getByRole('status')).toHaveTextContent('Offline')
		expect(screen.queryByRole('img', { name: /Live view/ })).toBeNull()
		expect(screen.queryByRole('button', { name: /Start browser|Stop browser|Restart browser/ })).toBeNull()
		expect(screen.getByRole('textbox', { name: 'Address' })).toBeDisabled()

		// The machine comes back: the API sends the status again with the host online.
		await emit(status({ state: 'running', url: 'http://localhost:5173/', hostOnline: true }))
		expect(screen.getByRole('status')).toHaveTextContent('Running')
		expect(screen.getByRole('img', { name: /Live view/ })).toBeVisible()
	})

	it('shares one watch between every view of the same task', async () => {
		render(
			<>
				<BrowserPanel taskId={TASK_ID} />
				<BrowserPanel taskId={TASK_ID} />
			</>,
		)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		await emit(status({ state: 'stopped' }))
		expect(screen.getAllByRole('heading', { name: 'Browser is off' })).toHaveLength(2)
		expect(api.watch).toHaveBeenCalledOnce()
	})

	it('reconnects when the watch ends, and shows that it is reconnecting', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true })
		try {
			render(<BrowserPanel taskId={TASK_ID} />)
			await waitFor(() => expect(api.watch).toHaveBeenCalledOnce())
			await emit(status({ state: 'running', url: 'about:blank' }))
			await act(async () => stream().end())
			expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…')
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_000)
			})
			await waitFor(() => expect(api.watch).toHaveBeenCalledTimes(2))
			await emit(status({ state: 'running', url: 'about:blank' }))
			expect(screen.getByRole('status')).toHaveTextContent('Running')
		} finally {
			vi.useRealTimers()
		}
	})

	it("counts the page's console errors and failed requests in the footer", async () => {
		render(<BrowserPanel taskId={TASK_ID} />)
		await waitFor(() => expect(api.watch).toHaveBeenCalled())
		const url = 'http://localhost:5173/signup'
		await emit(status({ state: 'running', url, diagnostics: { consoleErrors: 2, failedRequests: 1 } }))
		expect(screen.getByText('2 console errors')).toHaveClass('err')
		expect(screen.getByText('1 failed request')).toHaveClass('err')

		await emit(status({ state: 'running', url, diagnostics: { consoleErrors: 0, failedRequests: 3 } }))
		expect(screen.getByText('0 console errors')).not.toHaveClass('err')
		expect(screen.getByText('3 failed requests')).toHaveClass('err')

		// A status without diagnostics reads as a page without trouble.
		await emit(status({ state: 'running', url }))
		expect(screen.getByText('0 console errors')).toBeVisible()
		expect(screen.getByText('0 failed requests')).not.toHaveClass('err')

		await emit(status({ state: 'stopped' }))
		expect(screen.queryByText(/console error/)).toBeNull()
	})

	describe('driving the page', () => {
		/** A running page whose 1280×800 frame is drawn at half size in a 640×400 canvas box. */
		const running = async (driver?: Extract<BrowserEvent, { type: 'status' }>['status']['driver']) => {
			vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
				left: 0,
				top: 0,
				width: 640,
				height: 400,
				right: 640,
				bottom: 400,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			})
			render(<BrowserPanel taskId={TASK_ID} />)
			await waitFor(() => expect(api.watch).toHaveBeenCalled())
			await emit(
				status({ state: 'running', url: 'http://localhost:5173/', title: 'App', ...(driver && { driver }) }),
			)
			await emit(frame(0))
			await waitFor(() => expect(drawImage).toHaveBeenCalled())
			return screen.getByLabelText(/^Task browser page/)
		}
		const sentCommands = () => api.command.mock.calls.map(([input]) => (input as { command: unknown }).command)
		const inputs = () =>
			api.command.mock.calls.flatMap(([input]) => {
				const { command } = input as { command: { type: string; events?: unknown[] } }
				return command.type === 'input' ? (command.events ?? []) : []
			})

		it('sends clicks in page pixels, and keys and pastes while the page has focus', async () => {
			const page = await running()
			fireEvent.mouseDown(page, { clientX: 100, clientY: 50, button: 0, detail: 1 })
			fireEvent.mouseUp(window, { clientX: 100, clientY: 50, button: 0, detail: 1 })
			expect(page).toHaveFocus()
			fireEvent.keyDown(page, { key: 'a' })
			fireEvent.keyUp(page, { key: 'a' })
			fireEvent.keyDown(page, { key: 'Enter', shiftKey: true })
			fireEvent.paste(page, { clipboardData: { getData: () => 'hunter2' } })
			await waitFor(() => expect(inputs()).toHaveLength(6))
			expect(inputs()).toEqual([
				{ type: 'mouse', action: 'down', x: 200, y: 100, button: 'left', clickCount: 1, modifiers: 0 },
				{ type: 'mouse', action: 'up', x: 200, y: 100, button: 'left', clickCount: 1, modifiers: 0 },
				{ type: 'key', action: 'down', key: 'a', modifiers: 0 },
				{ type: 'key', action: 'up', key: 'a', modifiers: 0 },
				{ type: 'key', action: 'down', key: 'Enter', modifiers: 8 },
				{ type: 'text', text: 'hunter2' },
			])
			// Input failures are not worth an error toast.
			expect(api.command).toHaveBeenCalledWith(expect.anything(), { context: { silent: true } })
		})

		it('a drag released outside the page still releases the button on the page', async () => {
			const page = await running()
			fireEvent.mouseDown(page, { clientX: 100, clientY: 50, button: 0, detail: 1 })
			fireEvent.mouseMove(window, { clientX: 700, clientY: 50 })
			fireEvent.mouseUp(window, { clientX: 700, clientY: -10, button: 0, detail: 1 })
			await waitFor(() => expect(inputs()).toHaveLength(3))
			expect(inputs()).toEqual([
				{ type: 'mouse', action: 'down', x: 200, y: 100, button: 'left', clickCount: 1, modifiers: 0 },
				{ type: 'mouse', action: 'move', x: 1280, y: 100, modifiers: 0 },
				{ type: 'mouse', action: 'up', x: 1280, y: 0, button: 'left', clickCount: 1, modifiers: 0 },
			])
		})

		it('opens a typed address, and goes back, forward and reload from the toolbar', async () => {
			await running()
			const address = screen.getByRole('textbox', { name: 'Address' })
			fireEvent.focus(address)
			fireEvent.change(address, { target: { value: 'localhost:3000/login' } })
			fireEvent.submit(address)
			fireEvent.click(screen.getByRole('button', { name: 'Back' }))
			fireEvent.click(screen.getByRole('button', { name: 'Forward' }))
			fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
			await waitFor(() => expect(api.command).toHaveBeenCalledTimes(4))
			expect(sentCommands()).toEqual([
				{ type: 'navigate', url: 'localhost:3000/login' },
				{ type: 'back' },
				{ type: 'forward' },
				{ type: 'reload' },
			])
			// Once submitted, the bar shows the page's URL again.
			expect(address).toHaveValue('http://localhost:5173/')
		})

		it('covers the page while the agent drives: input and navigation are blocked until Take control', async () => {
			const page = await running({ kind: 'agent', agent: 'claude' })
			expect(screen.getByText('Claude is using the browser')).toBeVisible()
			expect(screen.getByRole('status')).toHaveTextContent('Claude is driving')
			expect(screen.getByRole('textbox', { name: 'Address' })).toBeDisabled()
			for (const name of ['Back', 'Forward', 'Reload'])
				expect(screen.getByRole('button', { name })).toBeDisabled()

			fireEvent.mouseDown(page, { clientX: 100, clientY: 50, button: 0, detail: 1 })
			fireEvent.keyDown(page, { key: 'a' })
			fireEvent.click(screen.getByRole('button', { name: 'Take control' }))
			await waitFor(() => expect(api.command).toHaveBeenCalledOnce())
			expect(sentCommands()).toEqual([{ type: 'take-control' }])

			await emit(status({ state: 'running', url: 'http://localhost:5173/', driver: { kind: 'user' } }))
			expect(screen.queryByText('Claude is using the browser')).toBeNull()
			expect(screen.getByRole('status')).toHaveTextContent("You're in control")
			fireEvent.keyDown(page, { key: 'b' })
			await waitFor(() => expect(inputs()).toEqual([{ type: 'key', action: 'down', key: 'b', modifiers: 0 }]))
		})

		it('names Codex when it drives, and Done hands the page back', async () => {
			await running({ kind: 'agent', agent: 'codex' })
			expect(screen.getByText('Codex is using the browser')).toBeVisible()
			await emit(status({ state: 'running', url: 'http://localhost:5173/', driver: { kind: 'user' } }))
			fireEvent.click(screen.getByRole('button', { name: 'Done' }))
			await waitFor(() => expect(sentCommands()).toEqual([{ type: 'release-control' }]))
		})
	})
})
