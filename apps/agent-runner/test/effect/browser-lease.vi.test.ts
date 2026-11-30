import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrowserEvent } from '@devflow/api-contract/lib/browser'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import type { NetworkBridge } from '@/browser/network-bridge'
import { BrowserTaskUnknownError } from '@/effects/services/browser/browser.errors'
import { makeBrowserService } from '@/effects/services/browser/browser.layer'
import type { AgentLeaseRequest, BrowserService } from '@/effects/services/browser/browser.service'

import { makeFakeBrowserLauncher } from '../mocks/browser.mock'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const CLAUDE: AgentLeaseRequest = { taskId: TASK_ID, sessionId: 'session-claude', agent: 'claude' }
const CODEX: AgentLeaseRequest = { taskId: TASK_ID, sessionId: 'session-codex', agent: 'codex' }

const directBridge: NetworkBridge = { forTask: () => Effect.succeed(null) }

/** A running task browser over a fake Chromium, in a throwaway DEVFLOW_HOME. */
const runningBrowser = Effect.gen(function* () {
	const home = yield* Effect.acquireRelease(
		Effect.promise(() => mkdtemp(join(tmpdir(), 'browser-lease-'))),
		(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
	)
	const fake = makeFakeBrowserLauncher()
	const service = yield* makeBrowserService({
		launcher: fake.launcher,
		home,
		taskSandbox: (taskId) =>
			taskId === TASK_ID ? Effect.succeed('none' as const) : Effect.fail(new BrowserTaskUnknownError({ taskId })),
		bridge: directBridge,
	})
	yield* service.start(TASK_ID)
	const page = fake.launches[0]?.page
	if (!page) throw new Error('no launch')
	return { service, page }
})

/** Lets forked fibers and the service's background status publishing run, in real time. */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))

const driver = (service: BrowserService['Service']) =>
	service.status(TASK_ID).pipe(Effect.map((status) => status.driver))

/** An agent call that holds the page until the test opens the gate. */
const heldCall = (service: BrowserService['Service'], request: AgentLeaseRequest) =>
	Effect.gen(function* () {
		const gate = yield* Deferred.make<void>()
		const fiber = yield* service
			.withAgentLease(request, Deferred.await(gate).pipe(Effect.as('done')))
			.pipe(Effect.forkChild)
		yield* settle
		return { fiber, finish: Deferred.succeed(gate, undefined) }
	})

describe('the task browser driver lease', () => {
	it.effect('an agent call takes the page, and keeps it 5 s after its last call', () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			expect(yield* driver(service)).toEqual({ kind: 'idle' })

			const call = yield* heldCall(service, CLAUDE)
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
			// A long call holds the page however long it runs.
			yield* TestClock.adjust('1 minute')
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
			yield* call.finish
			expect(yield* Fiber.join(call.fiber)).toBe('done')

			yield* TestClock.adjust('4 seconds')
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
			// The next call within the 5 s keeps the lease, and restarts the 5 s.
			yield* service.withAgentLease(CLAUDE, Effect.void)
			yield* TestClock.adjust('4 seconds')
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
			yield* TestClock.adjust('1 second')
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
		}).pipe(Effect.scoped),
	)

	it.effect("the end of the session's turn hands the page back at once", () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			yield* service.withAgentLease(CLAUDE, Effect.void)
			yield* service.turnEnded('another-session')
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
			yield* service.turnEnded(CLAUDE.sessionId)
			expect(yield* driver(service)).toEqual({ kind: 'idle' })

			// A turn that ends with a call in flight hands the page back when the call finishes.
			const call = yield* heldCall(service, CLAUDE)
			yield* service.turnEnded(CLAUDE.sessionId)
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
			yield* call.finish
			yield* Fiber.join(call.fiber)
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
		}).pipe(Effect.scoped),
	)

	it.effect("another agent's call in the task takes the lease over", () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			const claude = yield* heldCall(service, CLAUDE)
			yield* service.withAgentLease(CODEX, Effect.void)
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'codex' })
			// The lease lasts until both calls are done.
			yield* TestClock.adjust('10 seconds')
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'codex' })
			yield* claude.finish
			yield* Fiber.join(claude.fiber)
			yield* TestClock.adjust('5 seconds')
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
		}).pipe(Effect.scoped),
	)

	it.effect('while the user has control, an agent call waits for it, then takes the page', () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			yield* service.takeControl(TASK_ID)
			expect(yield* driver(service)).toEqual({ kind: 'user' })

			let ran = false
			const call = yield* service
				.withAgentLease(
					CLAUDE,
					Effect.sync(() => {
						ran = true
					}),
				)
				.pipe(Effect.forkChild)
			yield* settle
			yield* TestClock.adjust('20 seconds')
			expect(ran).toBe(false)
			yield* service.releaseControl(TASK_ID)
			yield* Fiber.join(call)
			expect(ran).toBe(true)
			expect(yield* driver(service)).toEqual({ kind: 'agent', agent: 'claude' })
		}).pipe(Effect.scoped),
	)

	it.effect('an agent call fails after waiting 30 s for a user who keeps control', () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			yield* service.takeControl(TASK_ID)
			const call = yield* service
				.withAgentLease(CLAUDE, Effect.succeed('ran'))
				.pipe(Effect.flip, Effect.forkChild)
			yield* settle
			// The user keeps working in the pane, which keeps their control alive.
			for (let second = 0; second < 30; second += 10) {
				yield* service.userAction(TASK_ID, { type: 'input', events: [{ type: 'text', text: 'x' }] })
				yield* TestClock.adjust('10 seconds')
			}
			const error = yield* Fiber.join(call)
			expect(error._tag).toBe('BrowserUserInControlError')
			expect(error.message).toBe('The user is controlling the browser. Try again shortly.')
			expect(yield* driver(service)).toEqual({ kind: 'user' })
		}).pipe(Effect.scoped),
	)

	it.effect("the user's control ends after 30 s without input", () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			yield* service.takeControl(TASK_ID)
			yield* TestClock.adjust('20 seconds')
			yield* service.userAction(TASK_ID, { type: 'back' })
			yield* TestClock.adjust('29 seconds')
			expect(yield* driver(service)).toEqual({ kind: 'user' })
			yield* TestClock.adjust('1 second')
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
		}).pipe(Effect.scoped),
	)

	it.effect('stop ends any lease, and a waiting agent call then finds the browser stopped', () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			yield* service.takeControl(TASK_ID)
			const call = yield* service
				.withAgentLease(CLAUDE, service.page(TASK_ID))
				.pipe(Effect.flip, Effect.forkChild)
			yield* settle
			yield* service.stop(TASK_ID)
			expect((yield* Fiber.join(call))._tag).toBe('BrowserNotRunningError')

			// A started browser begins idle, and stop drops an agent's lease too.
			yield* service.start(TASK_ID)
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
			yield* service.withAgentLease(CLAUDE, Effect.void)
			yield* service.stop(TASK_ID)
			yield* service.start(TASK_ID)
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
			// Taking control of a browser that is not running does nothing.
			yield* service.stop(TASK_ID)
			yield* service.takeControl(TASK_ID)
			yield* service.start(TASK_ID)
			expect(yield* driver(service)).toEqual({ kind: 'idle' })
		}).pipe(Effect.scoped),
	)

	it.effect("the user's navigation and input are dropped while an agent drives, and go through otherwise", () =>
		Effect.gen(function* () {
			const { service, page } = yield* runningBrowser
			const click = {
				type: 'input',
				events: [
					{ type: 'mouse', action: 'down', x: 10, y: 20, button: 'left', clickCount: 1, modifiers: 0 },
					{ type: 'mouse', action: 'up', x: 10, y: 20, button: 'left', clickCount: 1, modifiers: 0 },
				],
			} as const
			const call = yield* heldCall(service, CLAUDE)
			expect(yield* service.userAction(TASK_ID, click)).toBe('dropped')
			expect(yield* service.userAction(TASK_ID, { type: 'navigate', url: 'http://localhost:3000' })).toBe(
				'dropped',
			)
			yield* call.finish
			yield* Fiber.join(call.fiber)
			yield* service.turnEnded(CLAUDE.sessionId)

			// Idle: the user browses like in any browser.
			expect(yield* service.userAction(TASK_ID, click)).toBe('done')
			expect(yield* service.userAction(TASK_ID, { type: 'navigate', url: 'localhost:3000/signup' })).toBe('done')
			expect(yield* service.userAction(TASK_ID, { type: 'navigate', url: 'file:///etc/passwd' })).toBe('invalid')
			yield* service.userAction(TASK_ID, { type: 'reload' })
			yield* service.userAction(TASK_ID, { type: 'back' })
			yield* service.userAction(TASK_ID, { type: 'forward' })
			yield* settle
			expect(page.inputs).toEqual(click.events)
			expect(page.visited).toEqual(['http://localhost:3000/signup'])
			expect(page.actions).toEqual(['input:mouse', 'input:mouse', 'reload', 'back', 'forward'])

			yield* service.stop(TASK_ID)
			expect(yield* service.userAction(TASK_ID, click)).toBe('not-running')
		}).pipe(Effect.scoped),
	)

	it.effect('each change of driver is published as a status', () =>
		Effect.gen(function* () {
			const { service } = yield* runningBrowser
			const events: BrowserEvent[] = []
			yield* service.events.pipe(
				Stream.runForEach((event) => Effect.sync(() => events.push(event))),
				Effect.forkScoped,
			)
			yield* settle

			yield* service.withAgentLease(CLAUDE, Effect.void)
			yield* service.withAgentLease(CLAUDE, Effect.void)
			yield* settle
			yield* service.takeControl(TASK_ID)
			yield* settle
			yield* service.releaseControl(TASK_ID)
			yield* settle
			expect(events.flatMap((event) => (event.type === 'status' ? [event.status.driver] : []))).toEqual([
				{ kind: 'agent', agent: 'claude' },
				{ kind: 'user' },
				{ kind: 'idle' },
			])
		}).pipe(Effect.scoped),
	)
})
