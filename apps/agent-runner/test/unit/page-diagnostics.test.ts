import { describe, expect, test } from 'vitest'

import {
	consoleLevel,
	DIAGNOSTICS_RESULT_MAX_ENTRIES,
	describeTrouble,
	formatConsole,
	formatNetwork,
	isFailedRequest,
	PageDiagnostics,
	type RequestEntry,
	troubleHint,
} from '@/browser/page-diagnostics'

const request = (overrides: Partial<Omit<RequestEntry, 'id'>> = {}): Omit<RequestEntry, 'id'> => ({
	method: 'GET',
	url: 'http://localhost:5173/',
	resourceType: 'document',
	status: 200,
	failure: null,
	...overrides,
})

describe('PageDiagnostics', () => {
	test('keeps only the newest entries of each buffer', () => {
		const diagnostics = new PageDiagnostics({ consoleBufferSize: 3, requestBufferSize: 2 })
		for (let index = 1; index <= 5; index += 1) {
			diagnostics.recordConsole({ level: 'log', text: `message ${index}` })
			diagnostics.recordRequest(request({ url: `http://localhost:5173/${index}` }))
		}
		expect(diagnostics.consoleMessages().map((entry) => [entry.id, entry.text])).toEqual([
			[3, 'message 3'],
			[4, 'message 4'],
			[5, 'message 5'],
		])
		expect(diagnostics.requests().map((entry) => entry.url)).toEqual([
			'http://localhost:5173/4',
			'http://localhost:5173/5',
		])
		expect(diagnostics.lastConsoleId()).toBe(5)
	})

	test('cuts a huge message when it records it', () => {
		const diagnostics = new PageDiagnostics()
		diagnostics.recordConsole({ level: 'log', text: 'x'.repeat(10_000) })
		expect(diagnostics.consoleMessages()[0]?.text).toHaveLength(4_001)
	})

	test('since returns only the newer messages', () => {
		const diagnostics = new PageDiagnostics()
		diagnostics.recordConsole({ level: 'log', text: 'one' })
		diagnostics.recordConsole({ level: 'error', text: 'two' })
		diagnostics.recordException('TypeError: three')
		expect(diagnostics.consoleMessages(1).map((entry) => entry.text)).toEqual(['two', 'TypeError: three'])
		expect(diagnostics.consoleMessages(3)).toEqual([])
	})

	test('counts console errors and failed requests on the current page, and starts again on a new one', () => {
		const diagnostics = new PageDiagnostics()
		let changes = 0
		diagnostics.onChange(() => {
			changes += 1
		})
		diagnostics.recordConsole({ level: 'warning', text: 'deprecated' })
		diagnostics.recordConsole({ level: 'log', text: 'hello' })
		expect(changes).toBe(0)

		diagnostics.recordConsole({ level: 'error', text: 'boom' })
		diagnostics.recordException('Uncaught TypeError')
		diagnostics.recordRequest(request({ status: 404, resourceType: 'image' }))
		diagnostics.recordRequest(request({ status: null, failure: 'net::ERR_CONNECTION_REFUSED' }))
		diagnostics.recordRequest(request({ status: null, failure: 'net::ERR_ABORTED' }))
		diagnostics.recordRequest(request({ status: 304 }))
		expect(diagnostics.counts()).toEqual({ consoleErrors: 2, failedRequests: 2 })
		expect(changes).toBe(4)

		diagnostics.recordNavigation('http://localhost:5173/next')
		expect(diagnostics.counts()).toEqual({ consoleErrors: 0, failedRequests: 0 })
		expect(changes).toBe(5)
		// The buffers keep the earlier page, behind a marker.
		expect(diagnostics.consoleMessages().at(-1)).toMatchObject({
			kind: 'navigation',
			text: 'http://localhost:5173/next',
		})
		expect(diagnostics.requests()).toHaveLength(4)

		// A navigation from a page without trouble changes no counts.
		diagnostics.recordNavigation('http://localhost:5173/again')
		expect(changes).toBe(5)
	})

	test('countSince counts the trouble after a cursor', () => {
		const diagnostics = new PageDiagnostics()
		diagnostics.recordConsole({ level: 'error', text: 'before' })
		const cursor = diagnostics.cursor()
		diagnostics.recordConsole({ level: 'error', text: 'after' })
		diagnostics.recordConsole({ level: 'info', text: 'fine' })
		diagnostics.recordRequest(request({ status: 500 }))
		diagnostics.recordNavigation('http://localhost:5173/next')
		expect(diagnostics.countSince(cursor)).toEqual({ consoleErrors: 1, failedRequests: 1 })
	})

	test('failedOnly lists the requests that failed or got an HTTP error', () => {
		const diagnostics = new PageDiagnostics()
		diagnostics.recordRequest(request())
		diagnostics.recordRequest(request({ url: 'http://localhost:5173/api', status: 500, resourceType: 'fetch' }))
		diagnostics.recordRequest(
			request({ url: 'http://localhost:5173/x.js', status: null, failure: 'net::ERR_FAILED' }),
		)
		diagnostics.recordRequest(
			request({ url: 'http://localhost:5173/gone', status: null, failure: 'net::ERR_ABORTED' }),
		)
		expect(diagnostics.requests({ failedOnly: true }).map((entry) => entry.url)).toEqual([
			'http://localhost:5173/api',
			'http://localhost:5173/x.js',
		])
		expect(diagnostics.requests()).toHaveLength(4)
	})

	test('a listener stops hearing changes once unsubscribed', () => {
		const diagnostics = new PageDiagnostics()
		let changes = 0
		const unsubscribe = diagnostics.onChange(() => {
			changes += 1
		})
		diagnostics.recordException('one')
		unsubscribe()
		diagnostics.recordException('two')
		expect(changes).toBe(1)
	})
})

test('console API types map to five levels', () => {
	expect(['error', 'assert', 'warning', 'info', 'debug', 'log', 'table', 'trace'].map(consoleLevel)).toEqual([
		'error',
		'error',
		'warning',
		'info',
		'debug',
		'log',
		'log',
		'log',
	])
})

test('isFailedRequest: network errors and 4xx/5xx, but not cancellations or redirects', () => {
	expect(isFailedRequest({ id: 1, ...request({ status: 404 }) })).toBe(true)
	expect(isFailedRequest({ id: 1, ...request({ status: 302 }) })).toBe(false)
	expect(isFailedRequest({ id: 1, ...request({ status: null, failure: 'net::ERR_NAME_NOT_RESOLVED' }) })).toBe(true)
	expect(isFailedRequest({ id: 1, ...request({ status: null, failure: 'net::ERR_ABORTED' }) })).toBe(false)
	expect(isFailedRequest({ id: 1, ...request({ status: null }) })).toBe(false)
})

describe('results for the agent', () => {
	test('trouble reads as a sentence that names the tools to call', () => {
		expect(describeTrouble({ consoleErrors: 0, failedRequests: 0 })).toBeNull()
		expect(describeTrouble({ consoleErrors: 2, failedRequests: 1 })).toBe('2 console errors and 1 failed request')
		expect(troubleHint({ consoleErrors: 1, failedRequests: 0 })).toBe(
			'The page reported 1 console error; call browser_console to read them.',
		)
		expect(troubleHint({ consoleErrors: 0, failedRequests: 3 })).toBe(
			'The page reported 3 failed requests; call browser_network to read them.',
		)
		expect(troubleHint({ consoleErrors: 0, failedRequests: 0 })).toBeNull()
	})

	test('the console lists numbered messages with page markers, and how to read only newer ones', () => {
		const diagnostics = new PageDiagnostics()
		expect(formatConsole(diagnostics, undefined)).toBe(
			'Console errors on the current page: 0.\nThe page has logged nothing yet.',
		)
		diagnostics.recordNavigation('http://localhost:5173/signup')
		diagnostics.recordConsole({ level: 'log', text: 'ready', location: 'http://localhost:5173/src/main.ts:3' })
		diagnostics.recordException(
			'TypeError: email is undefined\n    at submit (http://localhost:5173/src/form.ts:12:5)',
		)
		expect(formatConsole(diagnostics, undefined)).toBe(
			[
				'Console errors on the current page: 1.',
				'#1 --- loaded http://localhost:5173/signup ---',
				'#2 [log] ready (http://localhost:5173/src/main.ts:3)',
				'#3 [uncaught] TypeError: email is undefined\n    at submit (http://localhost:5173/src/form.ts:12:5)',
				'Latest message: #3. Pass since: 3 to read only newer ones.',
			].join('\n'),
		)
		expect(formatConsole(diagnostics, 3)).toBe('Console errors on the current page: 1.\nNo messages after #3.')
	})

	test('a long console lists the newest messages and says how many it left out', () => {
		const diagnostics = new PageDiagnostics()
		for (let index = 0; index < DIAGNOSTICS_RESULT_MAX_ENTRIES + 5; index += 1) {
			diagnostics.recordConsole({ level: 'log', text: `line ${index}` })
		}
		const lines = formatConsole(diagnostics, undefined).split('\n')
		expect(lines[1]).toBe('(5 earlier messages omitted)')
		expect(lines[2]).toBe('#6 [log] line 5')
		expect(lines).toHaveLength(DIAGNOSTICS_RESULT_MAX_ENTRIES + 3)
	})

	test('the network lists requests with their outcome', () => {
		const diagnostics = new PageDiagnostics()
		expect(formatNetwork(diagnostics, false)).toBe(
			'Failed requests on the current page: 0.\nThe page has made no requests yet.',
		)
		expect(formatNetwork(diagnostics, true)).toBe('Failed requests on the current page: 0.\nNo request has failed.')
		diagnostics.recordRequest(request())
		diagnostics.recordRequest(
			request({ method: 'POST', url: 'http://localhost:5173/api/signup', resourceType: 'fetch', status: 500 }),
		)
		diagnostics.recordRequest(
			request({
				url: 'http://localhost:9999/x.js',
				resourceType: 'script',
				status: null,
				failure: 'net::ERR_CONNECTION_REFUSED',
			}),
		)
		diagnostics.recordRequest(
			request({ url: 'http://localhost:5173/slow', status: null, failure: 'net::ERR_ABORTED' }),
		)
		expect(formatNetwork(diagnostics, false)).toBe(
			[
				'Failed requests on the current page: 2.',
				'#1 GET http://localhost:5173/ → 200 (document)',
				'#2 POST http://localhost:5173/api/signup → 500 (fetch)',
				'#3 GET http://localhost:9999/x.js → net::ERR_CONNECTION_REFUSED (script)',
				'#4 GET http://localhost:5173/slow → cancelled (document)',
			].join('\n'),
		)
		expect(formatNetwork(diagnostics, true).split('\n').slice(1)).toEqual([
			'#2 POST http://localhost:5173/api/signup → 500 (fetch)',
			'#3 GET http://localhost:9999/x.js → net::ERR_CONNECTION_REFUSED (script)',
		])
	})
})
