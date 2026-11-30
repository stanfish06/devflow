import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Session } from '@devflow/db/tables/sessions'
import type { TaskWorkflowType } from '@devflow/schemas/effect/taskconfiguration'
import { createCollection, type SyncConfig } from '@tanstack/db'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useSettingsStore } from '@/hooks/stores/settingsStore'
import { setTaskTerminalStatus } from '@/minimalist/lib/task-terminal'

import { WiredTaskNavigation } from './WiredTaskNavigation'

type NavigationSession = Pick<Session, 'id' | 'task_id' | 'title' | 'summary' | 'archived' | 'status' | 'labels'> &
	Partial<Pick<Session, 'last_activity_at'>>

const { useSync, data, updateTask, selectSession, openView, closeTaskSidebarOnNarrow } = vi.hoisted(() => ({
	useSync: vi.fn(),
	selectSession: vi.fn(),
	openView: vi.fn(),
	closeTaskSidebarOnNarrow: vi.fn(),
	updateTask: vi.fn(async () => ({})),
	data: {
		sessions: [] as NavigationSession[],
		artifacts: [] as Array<{ id: string; file_name: string }>,
		workflowType: 'oneshot' as TaskWorkflowType,
	},
}))
vi.mock('./TaskDetails', () => ({ WiredTaskDetails: () => null }))
vi.mock('./BrowserNavButton', () => ({
	BrowserNavButton: () => (
		<button type="button" className="row">
			Browser
		</button>
	),
}))
vi.mock('@/orpc/client', () => ({ useApi: () => ({ client: { tasks: { update: updateTask } } }) }))
vi.mock('@/minimalist/lib/auto-advance', () => ({
	useTaskAutoAdvance: () => ({ available: false, on: false, handOffs: [], toggle: vi.fn() }),
}))
vi.mock('@/minimalist/lib/pull-requests', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/minimalist/lib/pull-requests')>()),
	useTaskPullRequest: () => ({ branch: null }),
}))
vi.mock('./ReviewPanel', () => ({ useDiffTotals: () => null }))
vi.mock('@/components/providers/SyncProvider', () => ({ useSync }))
vi.mock('@/minimalist/lib/data', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/minimalist/lib/data')>()),
	useTask: () => ({
		task: { id: 'task', name: 'Task name', workflow_type: data.workflowType },
		sessions: data.sessions,
	}),
	useTaskArtifacts: () => data.artifacts,
	canReview: () => false,
}))
vi.mock('@tanstack/react-router', () => ({
	Link: ({ children }: { children: ReactNode }) => <a href="#new-session">{children}</a>,
}))
vi.mock('@/minimalist/lib/task-navigation', () => ({
	useTaskNavigation: () => ({ search: {}, selectSession, open: openView }),
}))
vi.mock('@/minimalist/lib/ui-state', () => ({
	useUi: () => ({ closeTaskSidebarOnNarrow, toggleTaskSidebar: vi.fn() }),
}))

/** Exercise the same committed collection updates that Electric delivers to useSession. */
function syncedSession(initial: NavigationSession) {
	let current = initial
	let update: (fields: Pick<Session, 'title' | 'summary'>) => void = () => {
		throw new Error('Session collection has not subscribed')
	}
	const sync: SyncConfig<NavigationSession>['sync'] = ({ begin, write, commit, markReady }) => {
		begin()
		write({ type: 'insert', value: current })
		commit()
		markReady()
		update = (fields) => {
			current = { ...current, ...fields }
			begin()
			write({ type: 'update', value: current })
			commit()
		}
		return { loadSubset: () => true }
	}
	const collection = createCollection({
		getKey: (row: NavigationSession) => row.id,
		syncMode: 'on-demand',
		sync: { sync },
	})
	return { collection, update: (fields: Pick<Session, 'title' | 'summary'>) => update(fields) }
}

afterEach(() => {
	data.workflowType = 'oneshot'
	data.artifacts = []
	vi.unstubAllGlobals()
})

describe('task navigation session names', () => {
	it('shows a generated summary as soon as it syncs and preserves an explicit name on later summary updates', async () => {
		const initial: NavigationSession = {
			id: 'session',
			task_id: 'task',
			title: null,
			summary: null,
			archived: false,
			status: 'ready_for_input',
			labels: [],
		}
		data.sessions = [initial]
		const sessions = syncedSession(initial)
		useSync.mockReturnValue({ sessionsCollection: sessions.collection })
		render(<WiredTaskNavigation taskId="task" sessionId="session" />)
		const row = await screen.findByRole('button', { name: /^Untitled session,/ })
		expect(screen.getByRole('heading', { name: 'Task name' })).toBeInTheDocument()
		act(() => sessions.update({ title: null, summary: 'Generated session summary' }))
		await waitFor(() => expect(row.querySelector('.t')).toHaveTextContent('Generated session summary'))
		expect(row).toHaveAttribute('title', 'Generated session summary · The agent finished')
		expect(row).toHaveAttribute('aria-current', 'page')
		act(() => sessions.update({ title: 'My session name', summary: 'A newer summary' }))
		await waitFor(() => expect(row.querySelector('.t')).toHaveTextContent('My session name'))
		expect(row).toHaveAttribute('title', 'My session name · The agent finished')
	})

	it('keeps newest sessions first and opens another workflow session from the graph', async () => {
		vi.stubGlobal(
			'ResizeObserver',
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		data.workflowType = 'prd_tdd'
		const session = (id: string, title: string, phase: string, activity: bigint): NavigationSession => ({
			last_activity_at: activity,
			id,
			task_id: 'task',
			title,
			summary: null,
			archived: false,
			status: 'ready_for_input',
			labels: [{ name: `rpi:design-${phase.toLowerCase()}`, title: phase }],
		})
		// useTask returns sessions oldest first.
		data.sessions = [session('older', 'Older session', 'PRD', 1n), session('newer', 'Newer session', 'TDD', 2n)]
		const sync: SyncConfig<NavigationSession>['sync'] = ({ begin, write, commit, markReady }) => {
			begin()
			for (const value of data.sessions) write({ type: 'insert', value })
			commit()
			markReady()
			return { loadSubset: () => true }
		}
		const collection = createCollection({
			getKey: (row: NavigationSession) => row.id,
			syncMode: 'on-demand',
			sync: { sync },
		})
		useSync.mockReturnValue({ sessionsCollection: collection })
		render(<WiredTaskNavigation taskId="task" sessionId="older" />)
		await screen.findByRole('button', { name: /^Older session,/ })
		const rows = screen
			.getAllByRole('button', { name: /session,/ })
			.map((row) => row.querySelector('.t')?.textContent)
		expect(rows).toEqual(['Newer session', 'Older session'])
		const graph = screen.getByRole('region', { name: 'Workflow graph' })
		const current = await within(graph).findByText('Newer session')
		expect(current.closest('[aria-current="step"]')).toBeInTheDocument()
		expect(within(graph).getByText('Older session').closest('[aria-current="step"]')).toBeNull()
		fireEvent.click(current)
		expect(selectSession).toHaveBeenCalledWith('newer')
		expect(closeTaskSidebarOnNarrow).toHaveBeenCalled()
	})

	it('renames the task in place from the pencil after its title', async () => {
		data.sessions = []
		useSync.mockReturnValue({
			sessionsCollection: syncedSession({
				id: 'none',
				task_id: 'task',
				title: null,
				summary: null,
				archived: false,
				status: 'ready_for_input',
				labels: [],
			}).collection,
		})
		render(<WiredTaskNavigation taskId="task" />)
		expect(screen.getByRole('heading', { name: 'Task name' })).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Rename task' }))
		const field = screen.getByRole('textbox', { name: 'Task name' })
		expect(field).toHaveValue('Task name')
		expect(screen.queryByRole('dialog')).toBeNull()
		fireEvent.change(field, { target: { value: 'Renamed task' } })
		fireEvent.keyDown(field, { key: 'Enter' })
		await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Task name' })).toBeNull())
		expect(updateTask).toHaveBeenCalledWith({ taskId: 'task', name: 'Renamed task' })
	})

	it('cancels the rename with Escape', () => {
		data.sessions = []
		useSync.mockReturnValue({
			sessionsCollection: syncedSession({
				id: 'none',
				task_id: 'task',
				title: null,
				summary: null,
				archived: false,
				status: 'ready_for_input',
				labels: [],
			}).collection,
		})
		render(<WiredTaskNavigation taskId="task" />)
		fireEvent.click(screen.getByRole('button', { name: 'Rename task' }))
		fireEvent.keyDown(screen.getByRole('textbox', { name: 'Task name' }), { key: 'Escape' })
		expect(screen.getByRole('heading', { name: 'Task name' })).toBeInTheDocument()
		expect(updateTask).not.toHaveBeenCalled()
	})
})

describe('task navigation browser screenshots', () => {
	const session = (id: string, title: string): NavigationSession => ({
		id,
		task_id: 'task',
		title,
		summary: null,
		archived: false,
		status: 'ready_for_input',
		labels: [],
	})

	it('keeps screenshots out of the artifact list, in a collapsed browser folder with a folder per session', async () => {
		data.sessions = [
			session('0196a7b2-5c1e-7000-8000-0000009f8e7d', 'Review UI'),
			session('0196a7b2-5c1e-7000-8000-000000a1b2c3', 'Implement validation'),
		]
		data.artifacts = [
			{ id: 'shot-3', file_name: 'browser/a1b2c3/004-signup.jpg' },
			{ id: 'doc', file_name: '02-research-signup.md' },
			{ id: 'shot-2', file_name: 'browser/a1b2c3/003-signup.jpg' },
			{ id: 'shot-1', file_name: 'browser/9f8e7d/001-pricing.jpg' },
		]
		useSync.mockReturnValue({ sessionsCollection: syncedSession(data.sessions[0]!).collection })
		render(<WiredTaskNavigation taskId="task" />)
		const list = screen.getByRole('region', { name: 'Artifacts' })
		expect(within(list).getByRole('button', { name: '02-research-signup.md' })).toBeInTheDocument()
		expect(within(list).queryByRole('button', { name: /signup\.jpg/ })).toBeNull()

		const folder = within(list).getByRole('button', { name: 'Browser screenshots, 3' })
		expect(folder).toHaveAttribute('aria-expanded', 'false')
		expect(within(list).queryByRole('button', { name: /\d screenshots?$/ })).toBeNull()
		fireEvent.click(folder)
		expect(folder).toHaveAttribute('aria-expanded', 'true')

		// The newest session's folder opens with it, newest file first; the others stay folded.
		const newest = within(list).getByRole('button', { name: 'Implement validation, 2 screenshots' })
		expect(newest).toHaveAttribute('aria-expanded', 'true')
		expect(newest).toHaveTextContent('a1b2c3 · Implement validation')
		const files = within(within(list).getByRole('group', { name: 'Screenshots from Implement validation' }))
			.getAllByRole('button')
			.slice(1)
			.map((row) => row.textContent)
		expect(files).toEqual(['004-signup.jpg', '003-signup.jpg'])
		const older = within(list).getByRole('button', { name: 'Review UI, 1 screenshot' })
		expect(older).toHaveAttribute('aria-expanded', 'false')
		expect(within(list).queryByRole('button', { name: '001-pricing.jpg' })).toBeNull()
		fireEvent.click(older)
		fireEvent.click(within(list).getByRole('button', { name: '001-pricing.jpg' }))
		expect(openView).toHaveBeenCalledWith('artifact:shot-1')
	})

	it('shows no folder, and says there are no artifacts, without screenshots', () => {
		data.sessions = []
		useSync.mockReturnValue({
			sessionsCollection: syncedSession(session('none', 'None')).collection,
		})
		render(<WiredTaskNavigation taskId="task" />)
		expect(screen.queryByRole('button', { name: /^Browser screenshots/ })).toBeNull()
		expect(screen.getByText('No artifacts yet')).toBeInTheDocument()
	})
})

// Vitest stubs CSS imports, so read the stylesheet itself.
const styles = readFileSync(join(import.meta.dirname, '../styles.css'), 'utf8')

/** The declarations of one top-level rule in the minimalist stylesheet. */
function cssRule(selector: string) {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	const match = styles.match(new RegExp(`\\n\\t${escaped} \\{([^}]*)\\}`))
	if (!match?.[1]) throw new Error(`No rule for ${selector}`)
	return match[1].replace(/\s+/g, ' ').trim()
}

describe('task navigation list layout', () => {
	it('puts Sessions and Artifacts on the first two rows of the lists area', () => {
		data.sessions = []
		useSync.mockReturnValue({
			sessionsCollection: syncedSession({
				id: 'none',
				task_id: 'task',
				title: null,
				summary: null,
				archived: false,
				status: 'ready_for_input',
				labels: [],
			}).collection,
		})
		render(<WiredTaskNavigation taskId="task" />)
		expect(screen.queryByRole('region', { name: 'Workflow graph' })).toBeNull()
		const groups = screen.getByRole('navigation', { name: 'Sessions and artifacts' })
		expect(groups).toHaveClass('task-nav-groups')
		expect([...groups.children].map((child) => child.getAttribute('aria-label'))).toEqual(['Sessions', 'Artifacts'])
	})

	// CORE-1899: with flex shrink, a long artifact list took room from a short session list in
	// proportion to their lengths, so a few sessions were cut off mid-row above Artifacts.
	it('shares spare room between the lists equally instead of shrinking them by length', () => {
		expect(cssRule('.task-nav-groups')).toContain('display: grid;')
		// Without a shrinkable column, the longest name would widen the lists past the panel.
		expect(cssRule('.task-nav-groups')).toContain('grid-template-columns: minmax(0, 1fr);')
		// Unset, --task-sessions-h voids grid-template-rows, so both lists get these equal-share rows.
		expect(cssRule('.task-nav-groups')).toContain(
			'grid-auto-rows: minmax(60px, auto) minmax(60px, auto) max-content;',
		)
		// Set, the first row is the sessions list's own height: the dragged size, stopped at its last
		// session, and leaving 150px for the artifacts and the task views.
		expect(cssRule('.task-nav-groups')).toContain(
			'grid-template-rows: min-content minmax(min(60px, var(--task-sessions-h)), auto) max-content;',
		)
		expect(cssRule('.task-nav-sessions')).toContain('height: min(var(--task-sessions-h), 100cqh - 150px);')
		expect(cssRule('.task-nav-sessions')).toContain('max-height: max-content;')
		expect(cssRule('.task-nav-groups')).toContain('align-content: start;')
		expect(cssRule('.task-nav-group')).not.toMatch(/flex(-shrink)?:/)
		// Changes and the pull request keep their full height in a short window.
		expect(cssRule('.task-nav-views')).not.toContain('min-height')
	})

	// With the workflow graph the panel scrolls; the lists must not split what is left under it.
	it('lets the lists take their full height when the workflow graph makes the panel scroll', () => {
		expect(cssRule('.task-nav:has(.task-nav-graph) .task-nav-groups')).toContain('flex: none;')
		expect(cssRule('.task-nav:has(.task-nav-graph) .task-nav-groups')).toContain('container-type: inline-size;')
	})

	// A long artifact list could squeeze the sessions down to one row with no way to get them back.
	it('lets the sessions list be resized against the artifacts', () => {
		data.sessions = []
		useSync.mockReturnValue({
			sessionsCollection: syncedSession({
				id: 'none',
				task_id: 'task',
				title: null,
				summary: null,
				archived: false,
				status: 'ready_for_input',
				labels: [],
			}).collection,
		})
		render(
			<div className="minimalist-ui">
				<WiredTaskNavigation taskId="task" />
			</div>,
		)
		const sessions = screen.getByRole('region', { name: 'Sessions' })
		const handle = screen.getByRole('separator', { name: 'Resize sessions list' })
		expect(handle.parentElement).toBe(sessions)
		expect(handle).toHaveAttribute('aria-orientation', 'horizontal')
		const root = handle.closest<HTMLElement>('.minimalist-ui')!
		// Like the stylesheet: the list follows the variable up to its 140px of sessions.
		vi.spyOn(sessions, 'getBoundingClientRect').mockImplementation(() => {
			const set = Number.parseFloat(root.style.getPropertyValue('--task-sessions-h'))
			return { height: Math.min(Number.isNaN(set) ? 100 : set, 140), width: 220 } as DOMRect
		})
		fireEvent.keyDown(handle, { key: 'ArrowDown' })
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('116px')
		expect(localStorage.getItem('hl-min-width-task-sessions')).toBe('116')
		fireEvent.keyDown(handle, { key: 'ArrowUp' })
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('100px')
		// Past the last session the size stops, so the way back starts there.
		fireEvent.keyDown(handle, { key: 'ArrowDown' })
		fireEvent.keyDown(handle, { key: 'ArrowDown' })
		fireEvent.keyDown(handle, { key: 'ArrowDown' })
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('140px')
		expect(localStorage.getItem('hl-min-width-task-sessions')).toBe('140')
		fireEvent.keyDown(handle, { key: 'ArrowUp' })
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('124px')
		fireEvent.doubleClick(handle)
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('')
		expect(localStorage.getItem('hl-min-width-task-sessions')).toBeNull()
	})
})

describe('task terminal', () => {
	const emptySessions = () =>
		useSync.mockReturnValue({
			sessionsCollection: syncedSession({
				id: 'none',
				task_id: 'task',
				title: null,
				summary: null,
				archived: false,
				status: 'ready_for_input',
				labels: [],
			}).collection,
		})

	it('docks the terminal under the centre column while the right column spans both rows', () => {
		expect(cssRule('.task-content')).toContain('display: grid;')
		expect(cssRule('.task-content')).toContain('grid-template-columns: minmax(0, 1fr) auto;')
		expect(cssRule('.task-content')).toContain('grid-template-rows: minmax(0, 1fr) auto;')
		expect(cssRule('.task-primary')).toContain('grid-column: 1;')
		expect(cssRule('.task-primary')).toContain('grid-row: 1;')
		expect(cssRule('.task-term')).toContain('grid-column: 1;')
		expect(cssRule('.task-term')).toContain('grid-row: 2;')
		expect(cssRule('.task-right')).toContain('grid-column: 2;')
		expect(cssRule('.task-right')).toContain('grid-row: 1 / -1;')
	})

	it('toggles the terminal from its row, even for a task without reviewable changes', () => {
		data.sessions = []
		emptySessions()
		const toggle = vi.fn()
		const { rerender } = render(
			<WiredTaskNavigation taskId="task" terminal={{ open: false, available: true, toggle }} />,
		)
		const row = screen.getByRole('button', { name: 'Terminal' })
		expect(row).toHaveAttribute('aria-pressed', 'false')
		fireEvent.click(row)
		expect(toggle).toHaveBeenCalledOnce()
		expect(closeTaskSidebarOnNarrow).toHaveBeenCalled()
		rerender(<WiredTaskNavigation taskId="task" terminal={{ open: true, available: true, toggle }} />)
		expect(screen.getByRole('button', { name: 'Terminal' })).toHaveClass('sel')
	})

	it('says whether the shell is running or has exited', () => {
		data.sessions = []
		emptySessions()
		render(<WiredTaskNavigation taskId="task" terminal={{ open: true, available: true, toggle: vi.fn() }} />)
		const row = () => screen.getByRole('button', { name: /^Terminal/ })
		expect(row().querySelector('.meta')).toBeNull()
		act(() => setTaskTerminalStatus('task', 'running'))
		expect(row().querySelector('.meta')).toHaveTextContent('running')
		act(() => setTaskTerminalStatus('task', 'exited'))
		expect(row().querySelector('.meta')).toHaveTextContent('exited')
		act(() => setTaskTerminalStatus('other-task', 'running'))
		expect(row().querySelector('.meta')).toHaveTextContent('exited')
		act(() => setTaskTerminalStatus('task', null))
		expect(row().querySelector('.meta')).toBeNull()
	})

	it('leaves the row out where there is no terminal to drive', () => {
		data.sessions = []
		emptySessions()
		render(<WiredTaskNavigation taskId="task" />)
		expect(screen.queryByRole('button', { name: /Terminal/ })).toBeNull()
	})
	it('puts the Terminal row under the Browser row, outside the task views', () => {
		data.sessions = []
		emptySessions()
		useSettingsStore.setState({ agentBrowserEnabled: true })
		try {
			render(<WiredTaskNavigation taskId="task" terminal={{ open: false, available: true, toggle: vi.fn() }} />)
			const browser = screen.getByRole('button', { name: 'Browser' })
			expect(browser.nextElementSibling).toBe(screen.getByRole('button', { name: 'Terminal' }))
			expect(screen.queryByRole('region', { name: 'Task views' })).toBeNull()
		} finally {
			useSettingsStore.setState({ agentBrowserEnabled: false })
		}
	})
})
