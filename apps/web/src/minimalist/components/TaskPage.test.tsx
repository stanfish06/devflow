import type { Session } from '@devflow/db/tables/sessions'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { type ReactNode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettingsStore } from '@/hooks/stores/settingsStore'
import type { BrowserStatus } from '@/minimalist/lib/browser'
import { requestTerminal } from '@/minimalist/lib/terminal-requests'
import { UiProvider } from '@/minimalist/lib/ui-state'

import { MinimalistTaskPage } from './TaskPage'

const { data, route, navigate, mounts, browser, terminalMounts } = vi.hoisted(() => ({
	data: { task: null as unknown, sessions: [] as Session[], artifacts: [] as unknown[], canSend: true },
	route: { search: {} as Record<string, unknown> },
	navigate: vi.fn(),
	mounts: vi.fn(),
	browser: { status: null as BrowserStatus | null },
	terminalMounts: vi.fn(),
}))
vi.mock('./BrowserPanel', () => ({
	BrowserPanel: ({ taskId }: { taskId: string }) => <div>Live browser of {taskId}</div>,
}))
vi.mock('@/minimalist/lib/browser', () => ({
	useTaskBrowser: () => ({ status: browser.status, connected: true, unavailable: false, send: vi.fn() }),
}))
vi.mock('./TaskDetails', () => ({ WiredTaskDetails: () => null }))
vi.mock('@/minimalist/lib/auto-advance', () => ({
	useTaskAutoAdvance: () => ({ available: false, on: false, handOffs: [], toggle: vi.fn() }),
}))
vi.mock('@/minimalist/lib/pull-requests', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/minimalist/lib/pull-requests')>()),
	useTaskPullRequest: () => ({ branch: null }),
}))
vi.mock('@tanstack/react-router', () => ({
	useSearch: () => route.search,
	useNavigate: () => navigate,
	useLocation: ({ select }: { select: (location: unknown) => unknown }) => select({ state: {} }),
	Link: ({ children, to, search, ...props }: { children: ReactNode; to: string; search?: unknown }) => (
		<a href={to} data-search={JSON.stringify(search)} {...props}>
			{children}
		</a>
	),
}))
vi.mock('@/minimalist/lib/data', () => ({
	useTask: () => ({ task: data.task, sessions: data.sessions, isReady: true }),
	useSession: (id: string) => data.sessions.find((session) => session.id === id) ?? null,
	useTaskArtifacts: () => data.artifacts,
	canReview: (task: { workspace_id?: string | null }) => Boolean(task.workspace_id),
}))
vi.mock('@/minimalist/lib/access', () => ({ useSessionAccess: () => ({ canSendPrompt: data.canSend }) }))
vi.mock('@/components/diffs/TaskDiffScope', () => ({
	TaskDiffScope: ({ children }: { children: ReactNode }) => <div data-testid="diff-scope">{children}</div>,
}))
vi.mock('./ThreadView', () => ({
	ThreadView: ({ sessionId, visible }: { sessionId: string; visible: boolean }) => {
		const [draft, setDraft] = useState(() => {
			mounts(sessionId)
			return ''
		})
		return (
			<div data-testid="thread" data-visible={String(visible)}>
				<div className="composer">
					<textarea
						aria-label={`Draft ${sessionId}`}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</div>
			</div>
		)
	},
}))
vi.mock('./ArtifactPanel', () => ({
	ArtifactView: ({
		artifact,
		sessionId,
		focus,
	}: {
		artifact: { id: string }
		sessionId: string | null
		focus?: { comment?: string }
	}) => {
		const [draft, setDraft] = useState('')
		return (
			<div>
				Artifact {artifact.id}
				<output data-testid={`target-${artifact.id}`}>{sessionId ?? 'No recipient'}</output>
				<output>{focus?.comment}</output>
				<textarea
					aria-label={`Comment ${artifact.id}`}
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
				/>
			</div>
		)
	},
}))
vi.mock('./PullRequestPanel', () => ({ PullRequestPanel: () => <div>PR details</div> }))
vi.mock('./TerminalPane', () => ({
	TerminalPane: ({ sessionId, active, onClose }: { sessionId?: string; active: boolean; onClose?: () => void }) => {
		useState(() => terminalMounts(sessionId))
		return (
			<>
				<output data-testid="terminal" data-active={String(active)} data-session={sessionId ?? ''} />
				<textarea className="term-input" aria-label="Terminal input" />
				<button type="button" onClick={onClose}>
					Close terminal (stub)
				</button>
			</>
		)
	},
}))
vi.mock('./ReviewPanel', () => ({ ReviewPanel: () => <div>Files and diffs</div>, useDiffTotals: () => null }))
vi.mock('./WorkspaceSetup', () => ({ WorkspaceSetup: () => <div>Workspace recovery</div> }))

function session(id: string, createdAt: number, activity: number, archived = false) {
	return {
		id,
		task_id: 'task',
		title: `${id} session`,
		created_at: createdAt,
		updated_at: activity,
		last_activity_at: activity,
		archived,
		status: 'ready_for_input',
		labels: [],
	} as unknown as Session
}

beforeEach(() => {
	localStorage.clear()
	vi.clearAllMocks()
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
	data.task = { id: 'task', name: 'Actual task title', workspace_id: 'workspace' }
	data.sessions = [session('first', 1, 30), session('second', 2, 20), session('archived', 3, 100, true)]
	data.artifacts = [
		{ id: 'prd', file_name: 'prd.md' },
		{ id: 'research', file_name: 'research.md' },
	]
	data.canSend = true
	browser.status = { state: 'stopped' }
	useSettingsStore.setState({ agentBrowserEnabled: false })
	route.search = {}
	navigate.mockImplementation(({ search }) => {
		route.search = search
		return Promise.resolve()
	})
})
afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

function openPage(sessionId?: string) {
	const tree = () => (
		<UiProvider>
			<MinimalistTaskPage taskId="task" sessionId={sessionId ?? (route.search.session as string | undefined)} />
		</UiProvider>
	)
	const view = render(tree())
	return {
		...view,
		update: () => view.rerender(tree()),
		click: (name: string) => {
			fireEvent.click(screen.getByRole('button', { name }))
			view.rerender(tree())
		},
	}
}

describe('task destinations', () => {
	it('provides the diff context used by a directory session while omitting unsupported task views', () => {
		data.task = { id: 'task', name: 'Directory task', workspace_id: null, workspace_state: null }
		openPage('first')
		expect(within(screen.getByTestId('diff-scope')).getByTestId('thread')).toBeInTheDocument()
		expect(screen.queryByRole('navigation', { name: 'Task views' })).toBeNull()
	})
	it('shows long session and artifact lists without a reveal menu', () => {
		data.sessions = Array.from({ length: 12 }, (_, index) => session(`session-${index}`, index, index))
		data.artifacts = Array.from({ length: 12 }, (_, index) => ({
			id: `artifact-${index}`,
			file_name: `document-${index}.md`,
		}))
		openPage()
		expect(within(screen.getByRole('region', { name: 'Sessions' })).getAllByRole('button')).toHaveLength(12)
		expect(within(screen.getByRole('region', { name: 'Artifacts' })).getAllByRole('button')).toHaveLength(12)
		expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
	})
	it('does not read a companion hidden in a narrow drawer until opened', () => {
		vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
		route.search = { artifactId: 'prd' }
		openPage('first')
		expect(screen.getByTestId('thread')).toHaveAttribute('data-visible', 'false')
		fireEvent.click(screen.getByRole('button', { name: 'Open session panel' }))
		expect(screen.getByTestId('thread')).toHaveAttribute('data-visible', 'true')
		fireEvent.click(screen.getByRole('button', { name: 'Close session panel' }))
		expect(screen.getByTestId('thread')).toHaveAttribute('data-visible', 'false')
	})
	it('keeps all active sessions and task artifacts one click away under the actual title', () => {
		openPage()
		expect(screen.getByRole('heading', { name: 'Actual task title' })).toBeInTheDocument()
		const sessions = within(screen.getByRole('region', { name: 'Sessions' }))
		const toggle = sessions.getByRole('button', { name: 'Archived sessions, 1' })
		expect(sessions.getAllByRole('button')).toHaveLength(3)
		expect(sessions.queryByRole('button', { name: /archived session,/ })).toBeNull()
		fireEvent.click(toggle)
		expect(toggle).toHaveAttribute('aria-expanded', 'true')
		expect(sessions.getByRole('button', { name: /archived session,/ })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'first session, The agent finished' })).toHaveAttribute(
			'aria-current',
			'page',
		)
	})
	it('moves the same session beside artifacts and preserves its draft and artifact comment drafts', () => {
		const view = openPage('first')
		fireEvent.change(screen.getByRole('textbox', { name: 'Draft first' }), {
			target: { value: 'Unsent follow-up' },
		})
		view.click('prd.md')
		expect(screen.getByRole('textbox', { name: 'Draft first' })).toHaveValue('Unsent follow-up')
		expect(screen.getByRole('textbox', { name: 'Draft first' }).closest('.task-thread')).toHaveClass('task-right')
		fireEvent.change(screen.getByRole('textbox', { name: 'Comment prd' }), { target: { value: 'Unsent comment' } })
		view.click('research.md')
		view.click('prd.md')
		expect(screen.getByRole('textbox', { name: 'Comment prd' })).toHaveValue('Unsent comment')
		view.click('first session, The agent finished, open in right panel')
		expect(screen.getByRole('textbox', { name: 'Draft first' }).closest('.task-thread')).toHaveClass('task-primary')
		expect(screen.getByRole('textbox', { name: 'Draft first' })).toHaveValue('Unsent follow-up')
		expect(mounts).toHaveBeenCalledOnce()
	})
	it('opens pull requests on the right, retains the artifact, and restores its session on close', () => {
		const view = openPage('first')
		view.click('prd.md')
		view.click('Pull requests')
		expect(screen.getByRole('main', { name: 'Artifact' })).toBeVisible()
		expect(screen.getByRole('complementary', { name: 'Pull requests' })).toBeVisible()
		expect(screen.getByTestId('thread')).toHaveAttribute('data-visible', 'false')
		view.click('Close pull request panel')
		expect(screen.getByTestId('thread')).toHaveAttribute('data-visible', 'true')
		expect(screen.queryByText('PR details')).toBeNull()
	})
	it('fills Changes beside both navigation panes and hides session or PR until another explicit selection', () => {
		const view = openPage('first')
		view.click('prd.md')
		view.click('Pull requests')
		view.click('Changes')
		expect(screen.getByRole('complementary', { name: 'Task navigation' })).toBeVisible()
		expect(screen.getByRole('main', { name: 'Changes' })).toBeVisible()
		expect(screen.queryByText('PR details')).toBeNull()
		expect(screen.getByTestId('thread')).toHaveAttribute('data-visible', 'false')
		view.click('Pull requests')
		expect(screen.getByText('PR details')).toBeVisible()
		expect(screen.getByRole('main', { name: 'Changes' })).toBeVisible()
	})
	it('honors artifact/comment and archived session links without sending comments to archived history', () => {
		route.search = { artifactId: 'prd', commentId: 'linked-comment' }
		openPage('archived')
		expect(screen.getByText('linked-comment')).toBeVisible()
		expect(screen.getByTestId('target-prd')).toHaveTextContent('No recipient')
		expect(screen.getByRole('textbox', { name: 'Draft archived' })).toBeVisible()
	})
	it('keeps zero-session tasks and artifact readers usable with workspace recovery and New session', () => {
		data.sessions = []
		const view = openPage()
		expect(screen.getByText('Workspace recovery')).toBeVisible()
		expect(screen.getAllByRole('link', { name: 'New session' })).toHaveLength(2)
		view.click('prd.md')
		expect(screen.getByRole('main', { name: 'Artifact' })).toBeVisible()
		expect(screen.getByTestId('target-prd')).toHaveTextContent('No recipient')
		expect(screen.queryByTestId('thread')).toBeNull()
	})
	it('opens the terminal under the centre column from the Terminal row and closes it again', () => {
		const view = openPage('first')
		// A hidden region has no accessible name, so find the slot by its class.
		const pane = view.container.querySelector<HTMLElement>('section.task-term')
		if (!pane) throw new Error('no terminal slot')
		expect(pane).toHaveAttribute('aria-label', 'Terminal')
		expect(pane).not.toBeVisible()
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-active', 'false')
		view.click('Terminal')
		expect(pane).toBeVisible()
		expect(screen.getByRole('region', { name: 'Terminal' })).toBe(pane)
		expect(screen.getByRole('button', { name: 'Terminal' })).toHaveAttribute('aria-pressed', 'true')
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-active', 'true')
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-session', 'first')
		view.click('Terminal')
		expect(pane).not.toBeVisible()
		expect(screen.getByRole('button', { name: 'Terminal' })).toHaveAttribute('aria-pressed', 'false')
	})
	it('keeps the same terminal mounted while artifacts, changes, pull requests and sessions take the centre', () => {
		const view = openPage()
		view.click('Terminal')
		view.click('prd.md')
		expect(screen.getByRole('main', { name: 'Artifact' })).toBeVisible()
		expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
		view.click('research.md')
		view.click('Pull requests')
		view.click('Changes')
		expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
		fireEvent.click(screen.getByRole('button', { name: /^second session/ }))
		view.update()
		expect(route.search.session).toBe('second')
		expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-session', 'second')
		expect(terminalMounts).toHaveBeenCalledOnce()
	})
	it('keeps the terminal open across a remount of the page, per task', () => {
		const view = openPage('first')
		view.click('Terminal')
		expect(localStorage.getItem('hl-min-task-term:task')).toBe('open')
		view.unmount()
		const again = openPage('first')
		expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-active', 'true')
		again.unmount()
		data.task = { id: 'other-task', name: 'Another task', workspace_id: 'workspace' }
		render(
			<UiProvider>
				<MinimalistTaskPage taskId="other-task" sessionId="first" />
			</UiProvider>,
		)
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-active', 'false')
	})
	it('hides the pane when the terminal is closed from its header', () => {
		const view = openPage('first')
		view.click('Terminal')
		fireEvent.click(screen.getByRole('button', { name: 'Close terminal (stub)' }))
		view.update()
		expect(view.container.querySelector('section.task-term')).not.toBeVisible()
		expect(localStorage.getItem('hl-min-task-term:task')).toBeNull()
	})
	it('gives the terminal a top edge that resizes its height', () => {
		const view = openPage('first')
		view.click('Terminal')
		const handle = within(screen.getByRole('region', { name: 'Terminal' })).getByRole('separator', {
			name: 'Resize terminal',
		})
		expect(handle).toHaveClass('top')
		expect(handle).toHaveAttribute('aria-orientation', 'horizontal')
	})
	it('opens the terminal with ⌃`, then moves focus between it and the composer', () => {
		const view = openPage('first')
		act(() => requestTerminal())
		view.update()
		expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
		expect(screen.getByTestId('terminal')).toHaveAttribute('data-active', 'true')
		// The real pane focuses its input when it opens.
		const terminal = screen.getByLabelText('Terminal input')
		terminal.focus()
		act(() => requestTerminal())
		expect(screen.getByLabelText('Draft first')).toHaveFocus()
		act(() => requestTerminal())
		expect(terminal).toHaveFocus()
		expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
	})
	it('ignores ⌃` on a task without a session', () => {
		data.sessions = []
		const view = openPage()
		act(() => requestTerminal())
		view.update()
		expect(view.container.querySelector('section.task-term')).not.toBeVisible()
	})
	it('disables the Terminal row for a task without a session', () => {
		data.sessions = []
		openPage()
		const row = screen.getByRole('button', { name: /^Terminal/ })
		expect(row).toBeDisabled()
		expect(row).toHaveAttribute('title', 'Start a session to open a terminal')
	})
	it('keeps the selected recipient when switching artifacts and opening PR, and refuses a read-only recipient', () => {
		data.canSend = false
		const view = openPage('first')
		view.click('prd.md')
		expect(screen.getByTestId('target-prd')).toHaveTextContent('No recipient')
		data.canSend = true
		view.update()
		expect(screen.getByTestId('target-prd')).toHaveTextContent('first')
		view.click('research.md')
		expect(screen.getByTestId('target-research')).toHaveTextContent('first')
		view.click('Pull requests')
		expect(screen.getByTestId('target-research')).toHaveTextContent('first')
	})
})

describe('task browser', () => {
	it('opens the browser in the center from the sidebar, with the session beside it', () => {
		useSettingsStore.setState({ agentBrowserEnabled: true })
		const view = openPage('first')
		fireEvent.change(screen.getByRole('textbox', { name: 'Draft first' }), { target: { value: 'Unsent' } })
		view.click('Browser, off')

		expect(route.search).toEqual({ session: 'first', view: 'browser' })
		expect(screen.getByRole('main', { name: 'Browser' })).toHaveTextContent('Live browser of task')
		const thread = screen.getByRole('textbox', { name: 'Draft first' }).closest('.task-thread')
		expect(thread).toHaveClass('task-right')
		expect(thread).toHaveAttribute('aria-label', 'Companion session')
		expect(screen.getByRole('textbox', { name: 'Draft first' })).toHaveValue('Unsent')
		expect(screen.getByRole('button', { name: 'Browser, off' })).toHaveAttribute('aria-current', 'page')
		expect(
			screen.getByRole('button', { name: 'first session, The agent finished, open in right panel' }),
		).toBeVisible()

		// Picking the session again brings it back to the center.
		view.click('first session, The agent finished, open in right panel')
		expect(screen.queryByRole('main', { name: 'Browser' })).toBeNull()
		expect(screen.getByRole('textbox', { name: 'Draft first' }).closest('.task-thread')).toHaveClass('task-primary')
	})

	it("shows the browser's status in its sidebar row", () => {
		useSettingsStore.setState({ agentBrowserEnabled: true })
		browser.status = { state: 'running', url: 'http://localhost:5173/' }
		const view = openPage('first')
		expect(screen.getByRole('button', { name: 'Browser, running' })).toBeVisible()
		browser.status = { state: 'starting' }
		view.update()
		expect(screen.getByRole('button', { name: 'Browser, starting' })).toBeVisible()
		browser.status = { state: 'crashed', error: 'Chromium exited unexpectedly.' }
		view.update()
		expect(screen.getByRole('button', { name: 'Browser, crashed' })).toBeVisible()
		browser.status = { state: 'running', url: 'http://localhost:5173/', hostOnline: false }
		view.update()
		expect(screen.getByRole('button', { name: 'Browser, offline' })).toBeVisible()
	})

	it('has no browser while the agent browser is off, even from a browser link', () => {
		route.search = { view: 'browser' }
		openPage('first')
		expect(screen.queryByRole('button', { name: /^Browser/ })).toBeNull()
		expect(screen.queryByRole('main', { name: 'Browser' })).toBeNull()
		expect(screen.getByTestId('thread').closest('.task-thread')).toHaveClass('task-primary')
		expect(screen.getByRole('button', { name: 'first session, The agent finished' })).toHaveAttribute(
			'aria-current',
			'page',
		)
	})
})
