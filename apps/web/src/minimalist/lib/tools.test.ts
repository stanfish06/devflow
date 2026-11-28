import { describe, expect, it } from 'vitest'

import {
	askSummary,
	browserScreenshotPath,
	changesFiles,
	editCounts,
	latestTodos,
	summarizeStep,
	turnWrites,
} from '@/minimalist/lib/tools'
import type { ToolStep } from '@/minimalist/lib/transcript'

describe('changesFiles', () => {
	it('counts edit tools', () => {
		expect(changesFiles('Edit', {})).toBe(true)
		expect(changesFiles('MultiEdit', {})).toBe(true)
	})

	it('counts shell commands that write files', () => {
		for (const command of [
			"echo 'Third line.' >> README",
			'sed -i "" s/a/b/ x.ts',
			'cat x | tee out.txt',
			'git apply p.diff',
			'cd src && rm old.ts',
		])
			expect(changesFiles('Bash', { command })).toBe(true)
	})

	it('ignores reads and discarded output', () => {
		for (const command of [
			'cat README',
			'git status 2>&1',
			'ls > /dev/null',
			'grep -rn foo src 2>/dev/null',
			'bun test',
		])
			expect(changesFiles('Bash', { command })).toBe(false)
		expect(changesFiles('Read', { file_path: 'x' })).toBe(false)
	})
})

describe('editCounts', () => {
	const step = (name: string, input: Record<string, unknown>) => ({ name, input }) as unknown as ToolStep

	it('counts changed lines, not the context around them', () => {
		expect(editCounts(step('Edit', { old_string: 'a\nb', new_string: 'a\nb\nc' }))).toEqual({
			added: 1,
			removed: 0,
		})
		expect(editCounts(step('Edit', { old_string: 'a\nb\nc', new_string: 'a\nB\nc' }))).toEqual({
			added: 1,
			removed: 1,
		})
		expect(editCounts(step('Write', { content: 'apple\n' }))).toEqual({ added: 1, removed: 0 })
	})
})

describe('askSummary', () => {
	it('names the command, file or tool the agent is waiting on', () => {
		expect(askSummary('Bash', { command: 'bun run db:migrate\necho done' })).toEqual({
			text: 'Wants to run',
			code: 'bun run db:migrate',
		})
		expect(askSummary('Edit', { file_path: '/repo/src/host-status.ts' })).toEqual({
			text: 'Wants to edit',
			code: 'host-status.ts',
		})
		expect(askSummary('mcp__linear__create_issue', {})).toEqual({
			text: 'Wants to use',
			code: 'mcp__linear__create_issue',
		})
	})

	it('reads questions and plans as plain words', () => {
		expect(askSummary('AskUserQuestion', {})).toEqual({ text: 'Asked a question', code: null })
		expect(askSummary('ExitPlanMode', {})).toEqual({ text: 'Plan ready for review', code: null })
		expect(askSummary('Bash', {})).toEqual({ text: 'Wants to run a command', code: null })
	})
})

describe('turnWrites', () => {
	const tool = (name: string, input: Record<string, unknown>, isError = false) =>
		({ kind: 'tool', id: `${name}${JSON.stringify(input)}`, name, input, isError }) as unknown as ToolStep

	it('sums lines per file and sets task documents apart', () => {
		const { docs, files } = turnWrites([
			tool('Edit', { file_path: '/r/a.ts', old_string: 'x', new_string: 'y' }),
			tool('Read', { file_path: '/r/b.ts' }),
			tool('Write', { file_path: '/r/a.ts', content: 'one\ntwo\n' }),
			tool('Write', { file_path: '/r/.devflow/tasks/t/plan.md', content: '# Plan' }),
		])
		expect(docs).toEqual(['plan.md'])
		expect(files).toEqual([{ path: '/r/a.ts', added: 3, removed: 1 }])
	})

	it('leaves out edits that failed or were denied', () => {
		expect(turnWrites([tool('Edit', { file_path: '/r/a.ts', old_string: 'x', new_string: 'y' }, true)])).toEqual({
			docs: [],
			files: [],
		})
	})
})

describe('latestTodos', () => {
	const todos = (items: Array<[string, string]>) =>
		({
			kind: 'tool',
			name: 'TodoWrite',
			input: { todos: items.map(([content, status]) => ({ content, status })) },
		}) as unknown as ToolStep

	it('reads the last todo update', () => {
		expect(
			latestTodos([
				todos([['Read', 'in_progress']]),
				todos([
					['Read', 'completed'],
					['Write', 'bogus'],
				]),
			]),
		).toEqual([
			{ content: 'Read', status: 'completed' },
			{ content: 'Write', status: 'pending' },
		])
		expect(latestTodos([])).toEqual([])
	})
})

describe('summarizeStep for task browser tools', () => {
	const browser = (
		tool: string,
		input: Record<string, unknown> = {},
		{
			result = null,
			done = true,
			isError = false,
		}: { result?: string | null; done?: boolean; isError?: boolean } = {},
	) =>
		({
			kind: 'tool',
			name: `mcp__browser__${tool}`,
			input,
			result,
			isError,
			approvalStatus: null,
			startedAt: 0,
			endedAt: done ? 1 : null,
			children: [],
		}) as unknown as ToolStep

	it('names the page the agent opened, without the scheme', () => {
		expect(summarizeStep(browser('navigate', { url: 'http://localhost:5173' }))).toEqual({
			icon: 'globe',
			verb: 'Opened',
			target: 'localhost:5173',
			meta: null,
		})
		expect(summarizeStep(browser('navigate', { url: 'http://localhost:5173/' }))).toMatchObject({
			target: 'localhost:5173',
		})
		expect(summarizeStep(browser('navigate', { url: 'https://example.test/signup?x=1' }))).toMatchObject({
			target: 'example.test/signup?x=1',
		})
		expect(summarizeStep(browser('navigate', { url: 'localhost:3000/a' }, { done: false }))).toMatchObject({
			verb: 'Opening',
			target: 'localhost:3000/a',
		})
	})

	it('labels starting, stopping and checking the browser', () => {
		expect(summarizeStep(browser('start'))).toEqual({
			icon: 'globe',
			verb: 'Started the browser',
			target: null,
			meta: null,
		})
		expect(summarizeStep(browser('start', {}, { done: false })).verb).toBe('Starting the browser')
		expect(summarizeStep(browser('stop')).verb).toBe('Stopped the browser')
		expect(summarizeStep(browser('restart')).verb).toBe('Restarted the browser')
		expect(summarizeStep(browser('restart', {}, { done: false })).verb).toBe('Restarting the browser')
		expect(summarizeStep(browser('status')).verb).toBe('Checked the browser')
	})

	it('names the page a snapshot read, from its result', () => {
		const result = 'Page: Sign up\nURL: http://localhost:5173/signup\nElements are marked [ref=eN]'
		expect(summarizeStep(browser('snapshot', {}, { result }))).toEqual({
			icon: 'globe',
			verb: 'Read',
			target: 'localhost:5173/signup',
			meta: null,
		})
		expect(summarizeStep(browser('snapshot', {}, { done: false }))).toMatchObject({
			verb: 'Reading the page',
			target: null,
		})
		const notRunning = 'The task browser is not running. Call browser_start.'
		expect(summarizeStep(browser('snapshot', {}, { result: notRunning, isError: true }))).toMatchObject({
			verb: 'Read the page',
			target: null,
		})
	})

	it('names the page a screenshot shows, and finds the artifact it was saved as', () => {
		const path = '.devflow/tasks/signup-form/browser/a1b2c3/004-signup.jpg'
		const result = `Screenshot of http://localhost:5173/signup (1280×800)\n![screenshot](${path})`
		const shot = browser('screenshot', {}, { result })
		expect(summarizeStep(shot)).toEqual({
			icon: 'globe',
			verb: 'Took a screenshot of',
			target: 'localhost:5173/signup',
			meta: null,
		})
		expect(browserScreenshotPath(shot)).toBe(path)
		expect(summarizeStep(browser('screenshot', {}, { done: false }))).toMatchObject({
			verb: 'Taking a screenshot',
			target: null,
		})
		// Not kept as an artifact, failed, or another tool: nothing to show.
		expect(
			browserScreenshotPath(browser('screenshot', {}, { result: 'Screenshot of about:blank (1280×800)' })),
		).toBeNull()
		const notRunning = browser('screenshot', {}, { result: 'The task browser is not running.', isError: true })
		expect(browserScreenshotPath(notRunning)).toBeNull()
		expect(summarizeStep(notRunning).verb).toBe('Took a screenshot')
		expect(browserScreenshotPath(browser('snapshot', {}, { result }))).toBeNull()
	})

	it('names where back, forward and reload landed', () => {
		const went = (tool: string, result: string) => summarizeStep(browser(tool, {}, { result }))
		expect(went('back', 'Went back to http://localhost:5173/\nStatus: 200\nTitle: Home')).toEqual({
			icon: 'globe',
			verb: 'Went back to',
			target: 'localhost:5173',
			meta: null,
		})
		expect(went('forward', 'Went forward to http://localhost:5173/signup\nStatus: 200')).toMatchObject({
			verb: 'Went forward to',
			target: 'localhost:5173/signup',
		})
		expect(went('reload', 'Reloaded http://localhost:5173/signup\nStatus: 200')).toMatchObject({
			verb: 'Reloaded',
			target: 'localhost:5173/signup',
		})
		expect(summarizeStep(browser('back', {}, { done: false }))).toMatchObject({ verb: 'Going back', target: null })
		const noHistory = "There is no page to go back to in this browser's history."
		expect(summarizeStep(browser('back', {}, { result: noHistory, isError: true }))).toMatchObject({
			verb: 'Went back',
			target: null,
		})
		expect(summarizeStep(browser('reload', {}, { done: false })).verb).toBe('Reloading the page')
	})

	it('says what the agent waited for', () => {
		expect(summarizeStep(browser('wait_for', { text: 'Welcome' }))).toEqual({
			icon: 'globe',
			verb: 'Waited for',
			target: 'Welcome',
			meta: null,
		})
		expect(summarizeStep(browser('wait_for', { url: 'http://localhost:5173/dashboard' }))).toMatchObject({
			target: 'localhost:5173/dashboard',
		})
		expect(summarizeStep(browser('wait_for', { ms: 500 }))).toMatchObject({ verb: 'Waited', target: '500 ms' })
		expect(summarizeStep(browser('wait_for', { ms: 500 }, { done: false }))).toMatchObject({
			verb: 'Waiting for',
			target: '500 ms',
		})
	})

	it('labels reading the console and the network, with the trouble they found', () => {
		const consoleResult = 'Console errors on the current page: 2.\n#1 [error] boom'
		expect(summarizeStep(browser('console', {}, { result: consoleResult }))).toEqual({
			icon: 'globe',
			verb: 'Read the console',
			target: null,
			meta: '2 errors',
		})
		expect(
			summarizeStep(browser('console', {}, { result: 'Console errors on the current page: 0.\nNothing' })).meta,
		).toBeNull()
		expect(summarizeStep(browser('console', {}, { done: false })).verb).toBe('Reading the console')
		const networkResult = 'Failed requests on the current page: 1.\n#2 POST http://x/api → 500 (fetch)'
		expect(summarizeStep(browser('network', { failedOnly: true }, { result: networkResult }))).toEqual({
			icon: 'globe',
			verb: 'Checked failed requests',
			target: null,
			meta: '1 failed',
		})
		expect(summarizeStep(browser('network')).verb).toBe('Checked network requests')
	})

	it('names the element an action used, as the snapshot named it', () => {
		const clicked = 'Clicked button "Sign up" [ref=e5]\nCall browser_snapshot to see the result.'
		expect(summarizeStep(browser('click', { ref: 'e5' }, { result: clicked }))).toEqual({
			icon: 'globe',
			verb: 'Clicked',
			target: '“Sign up” button',
			meta: null,
		})
		expect(
			summarizeStep(
				browser(
					'type',
					{ ref: 'f5e3', text: 'a@b.test' },
					{ result: 'Typed into textbox "Email" [ref=f5e3] and pressed Enter' },
				),
			),
		).toMatchObject({ verb: 'Typed into', target: '“Email” textbox' })
		expect(
			summarizeStep(browser('hover', { ref: 'e9' }, { result: 'Hovered over generic [ref=e9]' })),
		).toMatchObject({ verb: 'Hovered over', target: 'generic' })
		expect(
			summarizeStep(
				browser(
					'select',
					{ ref: 'e7', value: 'Pro' },
					{ result: 'Selected "pro" in combobox "Plan" [ref=e7]' },
				),
			),
		).toEqual({ icon: 'globe', verb: 'Selected', target: 'Pro', meta: 'in “Plan” combobox' })
		// Running, failed, or not named by the snapshot: the ref.
		expect(summarizeStep(browser('click', { ref: 'e5' }, { done: false }))).toMatchObject({
			verb: 'Clicking',
			target: 'e5',
		})
		const stale = 'Element ref e5 is stale. Call browser_snapshot again.'
		expect(summarizeStep(browser('click', { ref: 'e5' }, { result: stale, isError: true })).target).toBe('e5')
		expect(summarizeStep(browser('click', { ref: 'e40' }, { result: 'Clicked e40' })).target).toBe('e40')
	})

	it('labels pressing keys, resizing and running JavaScript', () => {
		expect(summarizeStep(browser('press', { key: 'Enter' }))).toEqual({
			icon: 'globe',
			verb: 'Pressed',
			target: 'Enter',
			meta: null,
		})
		expect(summarizeStep(browser('resize', { width: 390, height: 844 }))).toMatchObject({
			verb: 'Resized the browser to',
			target: '390×844',
		})
		expect(summarizeStep(browser('evaluate', { expression: 'document.title' }))).toMatchObject({
			verb: 'Ran JavaScript',
			target: 'document.title',
		})
		const long = `(async () => {\n  return ${'x'.repeat(100)}\n})()`
		expect(summarizeStep(browser('evaluate', { expression: `${'a'.repeat(80)}` }, { done: false }))).toMatchObject({
			verb: 'Running JavaScript',
			target: `${'a'.repeat(60)}…`,
		})
		expect(summarizeStep(browser('evaluate', { expression: long })).target).toBe('(async () => {')
	})

	it('falls back to the generic MCP label for browser tools it does not know', () => {
		expect(summarizeStep(browser('future_tool'))).toEqual({
			icon: 'plug',
			verb: 'Called',
			target: 'browser.future_tool',
			meta: null,
		})
	})
})
