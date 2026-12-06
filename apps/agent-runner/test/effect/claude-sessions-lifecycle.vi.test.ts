import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Queue, Stream } from 'effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import { TestClock } from 'effect/testing'

import type { DaemonServices } from '@/agents/claudecode/types'
import { createInterruptState } from '@/agents/shared/interrupt-state.service'
import type { DaemonRuntime } from '@/effects/runtime'
import { ClaudeProcessEnvironment } from '@/effects/services/claude-sessions/claude-process-environment'
import { createClaudeSessionExecutor } from '@/effects/services/claude-sessions/claude-session-executor'
import { makeClaudeSessionsLive } from '@/effects/services/claude-sessions/claude-sessions.live'
import { ClaudeSessions } from '@/effects/services/claude-sessions/claude-sessions.service'
import { ClaudeSdk } from '@/effects/services/claude-sessions/sdk/claude-sdk-session.service'
import { DaemonApiLive } from '@/effects/services/daemon-api/daemon-api.layer'
import { DaemonApi } from '@/effects/services/daemon-api/daemon-api.service'
import { DaemonCollections } from '@/effects/services/daemon-collections/daemon-collections.service'
import { DaemonTaskSync } from '@/effects/services/daemon-task-sync'
import { DurableStreamFetch } from '@/effects/services/stream-producer/durable-stream-fetch'
import { GitRunnerConfigurationLive } from '@/effects/services/task-diff/git-command-runner.layer'
import { TaskDiffServiceRegistry } from '@/effects/services/task-diff/task-diff-service-registry.service'
import { handleContinueSession } from '@/handlers/sessions/on-session-continue'
import { HostUsageLimitsLive } from '@/lib/usage-limits/host-usage-limits'
import { WorkerRunId, workerRunContext } from '@/orpc/worker-run'

import { makeBasicEffectSession, makeSessionContext } from '../fixtures/effect-claude-runtime'
import { createMockDaemonServices } from '../helpers/create-mock-daemon-services'
import { makeSessionChange } from '../helpers/session-fixtures'
import { makeUnusedBrowserService } from '../mocks/browser.mock'
import { makeHostLoginGithubCredentials } from '../mocks/github-credentials.mock'
import { createMockORPCClient } from '../mocks/orpc-client.mock'
import { makeMockTaskWorkspaceContextLayer } from '../mocks/task-workspace-context.mock'

interface LifecycleControls {
	readonly events: Queue.Queue<SDKMessage>
	readonly closes: Queue.Queue<void>
	readonly sentPrompts: Queue.Queue<string>
	readonly readyForInput: Queue.Queue<void>
}

const resultEvent = { type: 'result', subtype: 'success' } as SDKMessage

function makeClaudeSessionsTestLayer(
	controls: LifecycleControls,
	closeSession: (sessionId: string) => Effect.Effect<void> = () =>
		Queue.offer(controls.closes, undefined).pipe(Effect.asVoid),
	onTurn: Effect.Effect<void> = Effect.void,
	currentSession: () => ReturnType<typeof makeBasicEffectSession> | undefined = () => undefined,
	onStatus: (status: string | undefined) => void = () => {},
) {
	const collections = {
		sessions: { get: currentSession, subscribeChanges: () => ({ unsubscribe: () => {} }) },
		approvals: { subscribeChanges: () => ({ unsubscribe: () => {} }) },
		tasks: { toArray: [] },
		workspaceSetup: { toArray: [] },
	} as unknown as DaemonServices['collections']
	const dependencies = Layer.mergeAll(
		GitRunnerConfigurationLive,
		HostUsageLimitsLive,
		Layer.succeed(
			ConfigProvider.ConfigProvider,
			ConfigProvider.fromUnknown({
				HOME: '/tmp',
				PATH: process.env.PATH ?? '',
				DEVFLOW_CLAUDE_PATH: process.execPath,
				DEVFLOW_CLAUDE_SESSION_IDLE_TTL: '10 minutes',
				DEVFLOW_SYNC_ORIGIN: 'http://127.0.0.1:1',
			}),
		),
		Layer.succeed(DaemonApi, {
			workerRecoveryContext: () => Effect.die('unused'),
			orchestrateWorker: () => Effect.die('unused'),
			updateProviderLogin: () => Effect.die('unused'),
			getWorkspaceRepositoryStatus: () => Effect.die('unused'),
			reportWorkspaceRepositoryResult: () => Effect.die('unused'),
			reportAgentCommands: () => Effect.die('unused'),
			getSessionWorkspaceSetup: () => Effect.die('unused'),
			getTaskWorkspaceContext: () => Effect.die('unused'),
			getSettings: () =>
				Effect.succeed({
					experimentalSubagentsEnabled: false,
					claudeCodeEffectRuntimeEnabled: false,
					haikuResearchSubagentsEnabled: false,
					commitTrackingEnabled: false,
					prTrackingEnabled: false,
					agentBrowserEnabled: false,
				}),
			listEnabledContextShards: () => Effect.succeed({ data: [] }),
			updateSession: (input) =>
				Effect.sync(() => onStatus(input.status)).pipe(
					Effect.andThen(
						(input.status === 'ready_for_input'
							? Queue.offer(controls.readyForInput, undefined)
							: Effect.void
						).pipe(Effect.as({ success: true, transactionId: 'update-1' })),
					),
				),
			createConversationEvent: () => Effect.die('unused'),
			recordUsage: () => Effect.succeed({ recorded: 0 }),
			ensureConversationStream: (input) =>
				Effect.succeed({ sessionId: input.sessionId, status: 'exists' as const }),
			createApproval: () => Effect.die('unused'),
			getArtifactComments: () => Effect.die('unused'),
			updateArtifactComments: () => Effect.die('unused'),
			replyToArtifactComment: () => Effect.die('unused'),
			getDiffComments: () => Effect.die('unused'),
			updateDiffComments: () => Effect.die('unused'),
			replyToDiffComment: () => Effect.die('unused'),
			researchLibrary: () => Effect.die('unused'),
			syncGitHubArtifactBacklink: () => Effect.die('unused'),
			updateWorkspaceSetup: () => Effect.die('unused'),
			resolveGithubToken: () => Effect.die('unused'),
			reportGithubRejection: () => Effect.die('unused'),
		}),
		makeMockTaskWorkspaceContextLayer(),
		makeHostLoginGithubCredentials(),
		Layer.succeed(DaemonCollections, {
			current: Effect.succeed(collections),
			sessionChanges: Stream.never,
			taskChanges: Stream.never,
			approvalChanges: Stream.never,
			workspaceSetupChanges: Stream.never,
			providerLoginChanges: Stream.never,
			taskUserSettingsChanges: Stream.never,
			workspaceSetups: Stream.never,
			workspaceSetupSessions: Stream.never,
			streamSessionChanges: () => Stream.never,
			streamApprovalChanges: () => Stream.never,
		}),
		Layer.succeed(DaemonTaskSync, { ensureTaskSync: () => Effect.die('unused') }),
		Layer.succeed(TaskDiffServiceRegistry, {
			requestCapture: () => Effect.die('unused'),
			registerWorkspace: () => Effect.die('unused'),
			suspendWorkspace: () => Effect.die('unused'),
			resumeWorkspace: () => Effect.die('unused'),
			drain: Effect.void,
		}),
		Layer.succeed(ClaudeProcessEnvironment, process.env),
		Layer.succeed(DurableStreamFetch, { fetch }),
		makeUnusedBrowserService(),
	).pipe(Layer.provideMerge(BunServices.layer))
	const sdk = Layer.succeed(ClaudeSdk, {
		open: (input) =>
			Effect.succeed({
				output: Stream.never,
				input: {
					sendMessage: (prompt: string) => Queue.offer(controls.sentPrompts, prompt).pipe(Effect.asVoid),
					close: closeSession(input.sessionId),
				},
				controls: {
					interrupt: Effect.void,
					setModel: () => Effect.void,
					setPermissionMode: () => Effect.void,
					supportedCommands: Effect.succeed([]),
					readUsage: Effect.succeed(undefined),
				},
				markCompleted: Effect.void,
			}),
	})
	const processOpenSession: Parameters<typeof makeClaudeSessionsLive>[0] = (input) => {
		const completeResult = (input.onResult ?? Effect.void).pipe(
			Effect.andThen(onTurn),
			Effect.andThen(Queue.offer(controls.readyForInput, undefined)),
		)
		return completeResult.pipe(
			Effect.andThen(Stream.fromQueue(controls.events).pipe(Stream.runForEach(() => completeResult))),
		)
	}
	return makeClaudeSessionsLive(processOpenSession).pipe(Layer.provideMerge(sdk), Layer.provideMerge(dependencies))
}

const makeControls = Effect.gen(function* () {
	return {
		events: yield* Queue.unbounded<SDKMessage>(),
		closes: yield* Queue.unbounded<void>(),
		sentPrompts: yield* Queue.unbounded<string>(),
		readyForInput: yield* Queue.unbounded<void>(),
	}
})

describe('ClaudeSessionsLive lifecycle', () => {
	it('closes the previous worker SDK and fences delayed callback writes across a cold continuation', async ({
		expect,
	}) => {
		const controls = await Effect.runPromise(makeControls)
		const first = makeBasicEffectSession({ id: crypto.randomUUID(), worker_run_id: crypto.randomUUID() })
		const next = { ...first, worker_run_id: crypto.randomUUID(), status: 'resuming' as const }
		const writes: Array<[string | undefined, string | undefined]> = []
		const client = createMockORPCClient({
			sessions: {
				update: async (input: { status?: string }) => {
					writes.push([input.status, workerRunContext.getStore()])
					return { success: true, transactionId: 'test' }
				},
			},
		})
		const write = (status: 'ready_for_input' | 'interrupted') =>
			Effect.gen(function* () {
				const api = yield* DaemonApi
				yield* api.updateSession({ sessionId: first.id, status })
			}).pipe(Effect.provide(DaemonApiLive(client)), Effect.orDie)
		const runtime = ManagedRuntime.make(
			makeClaudeSessionsTestLayer(controls, () => write('interrupted'), write('ready_for_input')),
		)
		const daemonRuntime = runtime as unknown as DaemonRuntime
		const execute = createClaudeSessionExecutor(daemonRuntime)
		const services = createMockDaemonServices({
			orpc: client,
			daemonRuntime,
			executors: {
				claude: execute,
				codelayer: async () => {
					throw new Error('Unexpected provider')
				},
				fold: async () => {
					throw new Error('Unexpected provider')
				},
			},
		})
		try {
			await execute({ ...makeSessionContext(first), services })
			await runtime.runPromise(Queue.take(controls.readyForInput))
			// SDK callbacks can come from outside the launch handler's async context.
			await runtime.runPromise(Queue.offer(controls.events, resultEvent))
			await runtime.runPromise(Queue.take(controls.readyForInput))
			const change = makeSessionChange({
				type: 'update',
				value: next,
				previousValue: { ...first, status: 'ready_for_input' },
			})
			await handleContinueSession(change, services)
			await runtime.runPromise(Queue.take(controls.readyForInput))
			await handleContinueSession(change, services)
			expect(writes).toEqual([
				['ready_for_input', first.worker_run_id],
				['ready_for_input', first.worker_run_id],
				['running', next.worker_run_id],
				['interrupted', first.worker_run_id],
				['ready_for_input', next.worker_run_id],
				['running', next.worker_run_id],
			])
		} finally {
			await runtime.dispose()
		}
	})
	for (const outcome of ['pause', 'newer generation'] as const) {
		it(`rechecks ${outcome} after the previous worker closes and before opening the replacement SDK`, async ({
			expect,
		}) => {
			const controls = await Effect.runPromise(makeControls)
			const first = makeBasicEffectSession({ id: crypto.randomUUID(), worker_run_id: crypto.randomUUID() })
			const next = { ...first, worker_run_id: crypto.randomUUID() }
			const last = { ...first, worker_run_id: crypto.randomUUID() }
			let current = first
			const closing = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const acknowledged = Promise.withResolvers<void>()
			const turns: Array<string | undefined> = []
			const runtime = ManagedRuntime.make(
				makeClaudeSessionsTestLayer(
					controls,
					() =>
						Effect.gen(function* () {
							if ((yield* WorkerRunId) === first.worker_run_id) {
								closing.resolve()
								yield* Effect.promise(() => release.promise)
							}
						}),
					Effect.gen(function* () {
						turns.push(yield* WorkerRunId)
					}),
					() => current,
					(status) => {
						if (status === 'interrupted') acknowledged.resolve()
					},
				),
			)
			const execute = createClaudeSessionExecutor(runtime as unknown as DaemonRuntime)
			const services = createMockDaemonServices({})
			const run = async (s: typeof first) =>
				execute({ ...makeSessionContext(s), services, interruptState: await createInterruptState() })
			try {
				await run(first)
				await runtime.runPromise(Queue.take(controls.readyForInput))
				current = next
				const second = run(next)
				await closing.promise
				current = outcome === 'pause' ? { ...next, status: 'interrupt_requested' } : last
				const third = outcome === 'pause' ? Promise.resolve() : run(last)
				release.resolve()
				await Promise.all([second, third])
				if (outcome === 'pause') await acknowledged.promise
				else await runtime.runPromise(Queue.take(controls.readyForInput))
				expect(turns).toEqual(
					outcome === 'pause' ? [first.worker_run_id] : [first.worker_run_id, last.worker_run_id],
				)
			} finally {
				release.resolve()
				await runtime.dispose()
			}
		})
	}

	it.effect('closes the actual SDK resource when the completed session reaches its idle TTL', ({ expect }) =>
		Effect.gen(function* () {
			const controls = yield* makeControls
			const session = makeBasicEffectSession()
			yield* Effect.gen(function* () {
				const sessions = yield* ClaudeSessions
				yield* sessions.executeClaudeSession({
					context: makeSessionContext(session),
					setupArtifactPaths: () => Promise.reject('unused'),
				})
				yield* Queue.take(controls.readyForInput)
				yield* TestClock.adjust('10 minutes')
				yield* Queue.take(controls.closes)
				expect(yield* Queue.size(controls.closes)).toBe(0)
				expect(yield* sessions.stopClaudeSession({ sessionId: session.id })).toBe('not-active')
			}).pipe(Effect.provide(makeClaudeSessionsTestLayer(controls)), Effect.scoped)
		}),
	)

	it.effect('lists sessions idle between turns as active until they stop or reach the idle TTL', ({ expect }) =>
		Effect.gen(function* () {
			const controls = yield* makeControls
			const first = makeBasicEffectSession()
			const second = makeBasicEffectSession({ id: 'effect-session-2' })
			yield* Effect.gen(function* () {
				const sessions = yield* ClaudeSessions
				expect(yield* sessions.activeSessionIds).toEqual([])
				for (const session of [first, second]) {
					yield* sessions.executeClaudeSession({
						context: makeSessionContext(session),
						setupArtifactPaths: () => Promise.reject('unused'),
					})
					yield* Queue.take(controls.readyForInput)
				}
				expect(yield* sessions.activeSessionIds).toEqual([first.id, second.id])

				expect(yield* sessions.stopClaudeSession({ sessionId: second.id })).toBe('stopped')
				expect(yield* sessions.activeSessionIds).toEqual([first.id])

				yield* TestClock.adjust('10 minutes')
				yield* Queue.take(controls.closes)
				yield* Queue.take(controls.closes)
				expect(yield* sessions.activeSessionIds).toEqual([])
			}).pipe(Effect.provide(makeClaudeSessionsTestLayer(controls)), Effect.scoped)
		}),
	)

	it.effect('closes on explicit stop and cancels then rearms idle cleanup around a follow-up', ({ expect }) =>
		Effect.gen(function* () {
			const controls = yield* makeControls
			const session = makeBasicEffectSession()
			yield* Effect.gen(function* () {
				const sessions = yield* ClaudeSessions
				yield* sessions.executeClaudeSession({
					context: makeSessionContext(session),
					setupArtifactPaths: () => Promise.reject('unused'),
				})
				yield* Queue.take(controls.readyForInput)
				yield* TestClock.adjust('9 minutes')
				expect(yield* sessions.deliverFollowUpMessage({ sessionId: session.id, prompt: 'again' })).toBe(
					'accepted',
				)
				expect(yield* Queue.take(controls.sentPrompts)).toBe('again')
				yield* TestClock.adjust('2 minutes')
				expect(yield* Queue.size(controls.closes)).toBe(0)
				yield* Queue.offer(controls.events, resultEvent)
				yield* Queue.take(controls.readyForInput)
				yield* TestClock.adjust('10 minutes')
				yield* Queue.take(controls.closes)

				const second = makeBasicEffectSession({ id: 'effect-session-2' })
				yield* sessions.executeClaudeSession({
					context: makeSessionContext(second),
					setupArtifactPaths: () => Promise.reject('unused'),
				})
				expect(yield* sessions.stopClaudeSession({ sessionId: second.id })).toBe('stopped')
				yield* Queue.take(controls.closes)
			}).pipe(Effect.provide(makeClaudeSessionsTestLayer(controls)), Effect.scoped)
		}),
	)

	it.effect('releases lifecycle admission when a Claude run fiber cannot finish cleanup', ({ expect }) =>
		Effect.gen(function* () {
			const controls = yield* makeControls
			const stuckCloseRelease = yield* Deferred.make<void>()
			const first = makeBasicEffectSession({ id: 'stuck-session' })
			const second = makeBasicEffectSession({ id: 'replacement-session' })
			const closeSession = (sessionId: string) =>
				sessionId === first.id
					? Deferred.await(stuckCloseRelease)
					: Queue.offer(controls.closes, undefined).pipe(Effect.asVoid)

			yield* Effect.gen(function* () {
				const sessions = yield* ClaudeSessions
				yield* sessions.executeClaudeSession({
					context: makeSessionContext(first),
					setupArtifactPaths: () => Promise.reject('unused'),
				})
				yield* Queue.take(controls.readyForInput)
				const stopFiber = yield* sessions.stopClaudeSession({ sessionId: first.id }).pipe(Effect.forkChild)
				yield* Effect.yieldNow
				yield* TestClock.adjust('15 seconds')
				expect(yield* Fiber.join(stopFiber)).toBe('timed-out')

				yield* sessions.executeClaudeSession({
					context: makeSessionContext(second),
					setupArtifactPaths: () => Promise.reject('unused'),
				})
				yield* Queue.take(controls.readyForInput)
				expect(yield* sessions.stopClaudeSession({ sessionId: second.id })).toBe('stopped')
				yield* Queue.take(controls.closes)
				yield* Deferred.succeed(stuckCloseRelease, undefined)
			}).pipe(Effect.provide(makeClaudeSessionsTestLayer(controls, closeSession)), Effect.scoped)
		}),
	)
})
