import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TerminalSessionHandlers, TerminalSessionOptions } from '@/minimalist/terminal/connection'

import { TerminalPane } from './TerminalPane'

const { sessions, terminals } = vi.hoisted(() => ({
	sessions: [] as Array<{
		options: TerminalSessionOptions
		send: ReturnType<typeof vi.fn>
		resize: ReturnType<typeof vi.fn>
		restart: ReturnType<typeof vi.fn>
		end: ReturnType<typeof vi.fn>
		reconnect: ReturnType<typeof vi.fn>
		dispose: ReturnType<typeof vi.fn>
	}>,
	terminals: [] as Array<{ reset: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> }>,
}))

vi.mock('@/collections/config', () => ({ VITE_PUBLIC_SYNC_ORIGIN: 'https://sync.test' }))
vi.mock('@/integrations/devflow/local-authkit', () => {
	const getAccessToken = async () => 'token'
	return { useAuth: () => ({ getAccessToken }) }
})
vi.mock('@/minimalist/terminal/terminal', () => ({
	Terminal: {
		create: async () => {
			const terminal = {
				cols: 80,
				rows: 24,
				open: vi.fn(),
				write: vi.fn(),
				reset: vi.fn(),
				focus: vi.fn(),
				text: () => '',
				onData: () => () => undefined,
				onResize: () => () => undefined,
				dispose: vi.fn(),
			}
			terminals.push(terminal)
			return terminal
		},
	},
}))
vi.mock('@/minimalist/terminal/connection', () => ({
	openTerminalSession: (options: TerminalSessionOptions) => {
		const session = {
			options,
			send: vi.fn(),
			resize: vi.fn(),
			restart: vi.fn(),
			end: vi.fn(),
			reconnect: vi.fn(),
			dispose: vi.fn(),
		}
		sessions.push(session)
		return session
	},
}))

const opened = { kind: 'none', cwd: '/work/tree', target: 'host' } as const

/** The handlers the pane gave its latest terminal session, wrapped in act. */
function relay(): TerminalSessionHandlers {
	const handlers = sessions.at(-1)?.options.handlers
	if (!handlers) throw new Error('no terminal session')
	return {
		onBytes: (bytes) => act(() => handlers.onBytes(bytes)),
		onStarting: (detail) => act(() => handlers.onStarting?.(detail)),
		onOpen: (control) => act(() => handlers.onOpen(control)),
		onReconnecting: (attempt) => act(() => handlers.onReconnecting(attempt)),
		onExited: (reason) => act(() => handlers.onExited(reason)),
	}
}

async function openPane(props: { active?: boolean; onClose?: () => void } = {}) {
	const view = render(
		<div className="minimalist-ui">
			<TerminalPane taskId="task" sessionId="session" active={props.active ?? true} onClose={props.onClose} />
		</div>,
	)
	await vi.waitFor(() => expect(terminals).toHaveLength(1))
	return view
}

beforeEach(() => {
	sessions.length = 0
	terminals.length = 0
})
afterEach(() => cleanup())

describe('TerminalPane', () => {
	it('waits to connect until the pane is first shown', async () => {
		const view = await openPane({ active: false })
		expect(sessions).toHaveLength(0)
		view.rerender(
			<div className="minimalist-ui">
				<TerminalPane taskId="task" sessionId="session" active />
			</div>,
		)
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		expect(sessions[0]?.options.target()).toMatchObject({ taskId: 'task', sessionId: 'session', cols: 80 })
	})

	it('starts the screen over when a shell opens or reattaches, and shows where it runs', async () => {
		await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onOpen({ t: 'attach', ...opened })
		expect(terminals[0]?.reset).toHaveBeenCalledOnce()
		expect(screen.getByText('/work/tree')).toBeInTheDocument()
		expect(screen.getByText('host')).toHaveClass('term-kind')
		relay().onBytes(new TextEncoder().encode('replayed'))
		expect(terminals[0]?.write).toHaveBeenCalledOnce()
	})

	it('shows what is starting until the shell opens', async () => {
		await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onStarting?.('Starting VM devflow-task-0123456789ab…')
		expect(screen.getByRole('status')).toHaveTextContent('Starting VM devflow-task-0123456789ab…')
		expect(screen.getByRole('button', { name: 'Restart terminal' })).toBeDisabled()
		relay().onOpen({ t: 'opened', kind: 'vm-task', cwd: '/work/tree', target: 'vm' })
		expect(screen.queryByRole('status')).not.toBeInTheDocument()
		expect(screen.getByText('vm-task')).toHaveClass('term-kind')
		expect(screen.getByText('/work/tree')).toBeInTheDocument()
	})

	it('shows reconnecting, then why the shell ended with a way back', async () => {
		await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onOpen({ t: 'opened', ...opened })
		relay().onReconnecting(1)
		expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…')
		relay().onExited('terminal ended')
		expect(screen.getByRole('status')).toHaveTextContent('terminal ended')
		expect(screen.getByRole('button', { name: 'Restart terminal' })).toBeDisabled()
		fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
		expect(sessions[0]?.reconnect).toHaveBeenCalledOnce()
	})

	it("shows which container a Docker task's shell is in, and reconnects after the agent run ended", async () => {
		await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onOpen({ t: 'opened', kind: 'docker', cwd: '/work/tree', target: 'agent container' })
		expect(screen.getByText('agent container')).toHaveClass('term-kind')
		relay().onExited('agent run ended')
		expect(screen.getByRole('status')).toHaveTextContent('agent run ended')
		const reconnect = screen.getByRole('button', { name: 'Reconnect' })
		expect(reconnect).toHaveAttribute('title', expect.stringContaining('fresh container'))
		fireEvent.click(reconnect)
		expect(sessions[0]?.reconnect).toHaveBeenCalledOnce()
		relay().onOpen({ t: 'opened', kind: 'docker', cwd: '/work/tree', target: 'fresh container (agent idle)' })
		expect(screen.getByText('fresh container (agent idle)')).toHaveClass('term-kind')
	})

	it('restarts the shell from the header', async () => {
		await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onOpen({ t: 'opened', ...opened })
		fireEvent.click(screen.getByRole('button', { name: 'Restart terminal' }))
		expect(sessions[0]?.restart).toHaveBeenCalledOnce()
	})

	it('ends the shell and hides the pane on close, and only detaches when unmounted', async () => {
		const onClose = vi.fn()
		const view = await openPane({ onClose })
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onOpen({ t: 'opened', ...opened })
		fireEvent.click(screen.getByRole('button', { name: 'Close terminal' }))
		expect(sessions[0]?.end).toHaveBeenCalledOnce()
		expect(onClose).toHaveBeenCalledOnce()
		view.unmount()
		expect(sessions[0]?.dispose).toHaveBeenCalledOnce()
		expect(sessions[0]?.end).toHaveBeenCalledOnce()
	})

	it('starts a new shell when the pane reopens after its shell ended', async () => {
		const view = await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		relay().onOpen({ t: 'opened', ...opened })
		relay().onExited('closed')
		const pane = (active: boolean) => (
			<div className="minimalist-ui">
				<TerminalPane taskId="task" sessionId="session" active={active} />
			</div>
		)
		view.rerender(pane(false))
		expect(sessions[0]?.reconnect).not.toHaveBeenCalled()
		view.rerender(pane(true))
		expect(sessions[0]?.reconnect).toHaveBeenCalledOnce()
	})

	it('keeps the connection across a session switch, asking from the new session next time', async () => {
		const view = await openPane()
		await vi.waitFor(() => expect(sessions).toHaveLength(1))
		view.rerender(
			<div className="minimalist-ui">
				<TerminalPane taskId="task" sessionId="other" active />
			</div>,
		)
		expect(sessions).toHaveLength(1)
		expect(sessions[0]?.dispose).not.toHaveBeenCalled()
		expect(sessions[0]?.options.target().sessionId).toBe('other')
	})
})
