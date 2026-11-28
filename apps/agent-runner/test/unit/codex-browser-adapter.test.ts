import { Effect } from 'effect'
import { describe, expect, test } from 'vitest'

import { BROWSER_TOOLS } from '@/browser/browser-tools'
import {
	codexBrowserTool,
	forCodex,
	isCodexBrowserTool,
	recordedBrowserToolCall,
	runCodexBrowserTool,
	toCodexContentItems,
	toDynamicTools,
} from '@/browser/codex-adapter'

import { makeFakeBrowserService } from '../mocks/browser.mock'

const context = { taskId: 'task', sessionId: 'session', agent: 'codex' } as const

describe('Codex dynamic tools', () => {
	test('every browser tool becomes a devflow_browser_ function with a JSON schema', () => {
		const tools = toDynamicTools()
		expect(tools.map((tool) => tool.name)).toEqual(BROWSER_TOOLS.map((spec) => `devflow_browser_${spec.name}`))
		for (const tool of tools) {
			expect(tool.type).toBe('function')
			expect(tool.inputSchema).not.toHaveProperty('$schema')
			expect(tool.inputSchema).toMatchObject({ type: 'object' })
		}
		const navigate = tools.find((tool) => tool.name === 'devflow_browser_navigate')
		expect(navigate?.inputSchema).toEqual({
			type: 'object',
			properties: { url: expect.objectContaining({ type: 'string', description: expect.any(String) }) },
			required: ['url'],
			additionalProperties: false,
		})
	})

	test('descriptions name the tools the way Codex has them', () => {
		const navigate = toDynamicTools().find((tool) => tool.name === 'devflow_browser_navigate')
		expect(navigate?.description).toContain('call devflow_browser_snapshot to read the page')
		expect(navigate?.description).not.toMatch(/(?<![\w-])browser_snapshot/)
	})

	test('only names a known tool as Codex has it', () => {
		expect(codexBrowserTool('devflow_browser_navigate')?.name).toBe('navigate')
		expect(isCodexBrowserTool('devflow_browser_start')).toBe(true)
		expect(isCodexBrowserTool('mcp__browser__navigate')).toBe(false)
		expect(isCodexBrowserTool('devflow_browser_fly')).toBe(false)
		expect(isCodexBrowserTool(undefined)).toBe(false)
	})

	test('rewrites tool references but leaves other text alone', () => {
		expect(forCodex('The task browser is not running. Call browser_start.')).toBe(
			'The task browser is not running. Call devflow_browser_start.',
		)
		expect(forCodex('devflow_browser_start and my_browser_start and browser_fly')).toBe(
			'devflow_browser_start and my_browser_start and browser_fly',
		)
	})
})

describe('Codex tool results', () => {
	test('text becomes inputText, and a screenshot an inputImage data URL after its artifact reference', () => {
		expect(toCodexContentItems({ isError: false, text: 'Opened http://localhost:5173/' })).toEqual([
			{ type: 'inputText', text: 'Opened http://localhost:5173/' },
		])
		const path = '.devflow/tasks/signup-form/browser/a1b2c3/001-home.jpg'
		expect(
			toCodexContentItems({
				isError: false,
				text: 'Screenshot of http://localhost:5173/ (1280×800)',
				image: { jpegBase64: 'AAAA', artifactPath: path },
			}),
		).toEqual([
			{ type: 'inputText', text: `Screenshot of http://localhost:5173/ (1280×800)\n![screenshot](${path})` },
			{ type: 'inputImage', imageUrl: 'data:image/jpeg;base64,AAAA' },
		])
		// A screenshot that could not be kept has nothing to reference.
		expect(toCodexContentItems({ isError: false, text: 'Screenshot', image: { jpegBase64: 'AAAA' } })).toEqual([
			{ type: 'inputText', text: 'Screenshot' },
			{ type: 'inputImage', imageUrl: 'data:image/jpeg;base64,AAAA' },
		])
	})

	test('a screenshot call saves the artifact and records only its reference', async () => {
		const { browser, page } = makeFakeBrowserService()
		const saved: string[] = []
		const screenshots = {
			save: async ({ pageUrl }: { pageUrl: string }) => {
				saved.push(pageUrl)
				return {
					fileName: 'browser/sion00/001-signup.jpg',
					artifactPath: '.devflow/tasks/t/browser/sion00/001-signup.jpg',
					uploaded: true,
				}
			},
		}
		await Effect.runPromise(runCodexBrowserTool(browser, context, 'devflow_browser_start', {}))
		page.currentUrl = 'http://localhost:5173/signup'
		const reply = await Effect.runPromise(
			runCodexBrowserTool(browser, { ...context, screenshots }, 'devflow_browser_screenshot', {}),
		)
		expect(saved).toEqual(['http://localhost:5173/signup'])
		expect(reply).toEqual({
			success: true,
			contentItems: [
				{
					type: 'inputText',
					text: 'Screenshot of http://localhost:5173/signup (1280×800)\n![screenshot](.devflow/tasks/t/browser/sion00/001-signup.jpg)',
				},
				{
					type: 'inputImage',
					imageUrl: `data:image/jpeg;base64,${Buffer.from(page.screenshotBytes).toString('base64')}`,
				},
			],
		})
		const recorded = recordedBrowserToolCall({ tool: 'devflow_browser_screenshot', ...reply })
		expect(recorded?.toolName).toBe('mcp__browser__screenshot')
		expect(recorded?.result).toBe(
			'Screenshot of http://localhost:5173/signup (1280×800)\n![screenshot](.devflow/tasks/t/browser/sion00/001-signup.jpg)',
		)
		expect(recorded?.result).not.toContain('base64')
	})

	test('runs a call against the task browser and reports failures as unsuccessful results', async () => {
		const { browser, page } = makeFakeBrowserService()
		const navigate = (url: unknown) =>
			Effect.runPromise(runCodexBrowserTool(browser, context, 'devflow_browser_navigate', { url }))

		expect(await navigate('localhost:5173')).toEqual({
			success: false,
			contentItems: [{ type: 'inputText', text: 'The task browser is not running. Call devflow_browser_start.' }],
		})
		await Effect.runPromise(runCodexBrowserTool(browser, context, 'devflow_browser_start', {}))
		page.currentTitle = 'Vite App'
		const opened = await navigate('localhost:5173')
		expect(opened.success).toBe(true)
		expect(opened.contentItems[0]).toMatchObject({
			type: 'inputText',
			text: expect.stringContaining('Title: Vite App'),
		})
		expect(page.visited).toEqual(['http://localhost:5173/'])
		expect((await navigate(42)).success).toBe(false)
	})

	test('an unknown tool is an unsuccessful result', async () => {
		const { browser } = makeFakeBrowserService()
		expect(await Effect.runPromise(runCodexBrowserTool(browser, context, 'devflow_browser_fly', {}))).toEqual({
			success: false,
			contentItems: [{ type: 'inputText', text: 'devflow_browser_fly is not a task browser tool.' }],
		})
	})
})

describe('recorded Codex browser calls', () => {
	test('records a completed call under the Claude tool name, with its text', () => {
		expect(
			recordedBrowserToolCall({
				tool: 'devflow_browser_navigate',
				arguments: { url: 'http://localhost:5173' },
				success: true,
				contentItems: [
					{ type: 'inputText', text: 'Opened http://localhost:5173/' },
					{ type: 'inputImage', imageUrl: 'data:image/jpeg;base64,AAAA' },
					{ type: 'inputText', text: 'Title: Vite App' },
				],
			}),
		).toEqual({
			toolName: 'mcp__browser__navigate',
			input: { url: 'http://localhost:5173' },
			result: 'Opened http://localhost:5173/\nTitle: Vite App',
		})
	})

	test('a call Codex could not complete records a failure', () => {
		expect(recordedBrowserToolCall({ tool: 'devflow_browser_status', contentItems: null, success: false })).toEqual(
			{ toolName: 'mcp__browser__status', input: {}, result: 'The browser tool call failed.' },
		)
	})

	test('other dynamic tools are not recorded', () => {
		expect(recordedBrowserToolCall({ tool: 'something_else', contentItems: [] })).toBeNull()
	})
})
