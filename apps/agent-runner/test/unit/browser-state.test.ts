import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { isResumableUrl, readBrowserState, writeBrowserState } from '@/browser/browser-state'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const PHONE = { width: 390, height: 844 }

let home: string
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), 'browser-state-'))
})
afterEach(async () => {
	await rm(home, { recursive: true, force: true })
})

const stateFile = () => join(home, 'browser', TASK_ID, 'state.json')

describe('browser state.json', () => {
	it('is empty for a task that never saved one', async () => {
		expect(await readBrowserState(home, TASK_ID)).toEqual({})
	})

	it('keeps the last page and viewport', async () => {
		await writeBrowserState(home, TASK_ID, { url: 'http://localhost:5173/signup', viewport: PHONE })
		expect(await readBrowserState(home, TASK_ID)).toEqual({
			lastUrl: 'http://localhost:5173/signup',
			viewport: PHONE,
		})
		expect(JSON.parse(await readFile(stateFile(), 'utf8'))).toEqual({
			lastUrl: 'http://localhost:5173/signup',
			viewport: PHONE,
		})
	})

	it('keeps the last real page when the browser shows an error page or a blank one', async () => {
		await writeBrowserState(home, TASK_ID, { url: 'https://example.test/', viewport: PHONE })
		await writeBrowserState(home, TASK_ID, { url: 'chrome-error://chromewebdata/', viewport: PHONE })
		await writeBrowserState(home, TASK_ID, { url: 'about:blank', viewport: { width: 1280, height: 800 } })
		expect(await readBrowserState(home, TASK_ID)).toEqual({
			lastUrl: 'https://example.test/',
			viewport: { width: 1280, height: 800 },
		})
	})

	it('ignores what it cannot use: a broken file, a bad URL, a viewport out of bounds', async () => {
		await mkdir(join(home, 'browser', TASK_ID), { recursive: true })
		await writeFile(stateFile(), '{"lastUrl":')
		expect(await readBrowserState(home, TASK_ID)).toEqual({})
		await writeFile(
			stateFile(),
			JSON.stringify({ lastUrl: 'file:///etc/passwd', viewport: { width: 10, height: 99_999 } }),
		)
		expect(await readBrowserState(home, TASK_ID)).toEqual({})
		await writeFile(stateFile(), JSON.stringify({ lastUrl: 'http://localhost:3000/', viewport: 'big' }))
		expect(await readBrowserState(home, TASK_ID)).toEqual({ lastUrl: 'http://localhost:3000/' })
	})

	it('refuses task ids that would escape the browser directory', async () => {
		expect(await readBrowserState(home, '../escape')).toEqual({})
		await expect(writeBrowserState(home, '../escape', { url: 'http://x/', viewport: PHONE })).rejects.toThrow()
	})

	it('reopens only http and https pages', () => {
		expect(isResumableUrl('http://localhost:5173/')).toBe(true)
		expect(isResumableUrl('https://example.test/a?b#c')).toBe(true)
		for (const url of ['about:blank', 'chrome-error://chromewebdata/', 'file:///tmp/x', 'data:text/html,x', 'nope'])
			expect(isResumableUrl(url)).toBe(false)
	})
})
