import { Deferred, Effect, Stream } from 'effect'

import { isInterruptRequestedEvent, shouldResumeAfterInterrupt } from '@/agents/claudecode/interrupts'
import { isModelChangeEvent } from '@/agents/claudecode/model-changes'
import { isPermissionModeChangeEvent, mapToSdkPermissionMode } from '@/agents/claudecode/permission-mode'
import type { InterruptStateService } from '@/agents/shared/interrupt-state.service'

import type { DaemonCollectionsService } from '../../daemon-collections/daemon-collections.service'
import { resolveModelForSdk } from '../query-options'
import type { ClaudeSdkSession } from '../sdk/claude-sdk-session.service'

export function observeLiveSessionControls(input: {
	readonly sessionId: string
	readonly workerRunId?: string | null
	readonly workerObservesStops?: boolean
	readonly collections: DaemonCollectionsService
	readonly sdkSession: ClaudeSdkSession
	readonly interruptState: InterruptStateService
}) {
	return input.collections.streamSessionChanges(input.sessionId).pipe(
		Stream.runForEach((change) => {
			if (input.workerRunId !== undefined && (change.value.worker_run_id ?? null) !== input.workerRunId)
				return Effect.void
			if (!input.workerObservesStops && isInterruptRequestedEvent(change, input.sessionId)) {
				const replacementPrompt = shouldResumeAfterInterrupt(change).newPrompt
				return input.interruptState.markInterrupted(replacementPrompt).pipe(
					Effect.andThen(Effect.logInfo('Interrupt requested, interrupting Claude SDK session')),
					Effect.andThen(
						input.sdkSession.controls.interrupt.pipe(
							Effect.tap(() => Effect.logInfo('Claude SDK session interrupted successfully')),
							Effect.catch((error) => Effect.logError('Error interrupting Claude SDK session', error)),
						),
					),
					Effect.ensuring(input.sdkSession.input.close),
					Effect.annotateLogs({ sessionId: input.sessionId }),
					Effect.uninterruptible,
				)
			}

			if (isModelChangeEvent(change, input.sessionId) && change.value.model) {
				const model = resolveModelForSdk(change.value.model)
				return input.sdkSession.controls.setModel(model).pipe(
					Effect.tap(() =>
						Effect.logInfo('SDK model updated successfully').pipe(
							Effect.annotateLogs({ sessionId: input.sessionId, model }),
						),
					),
					Effect.catch((error) => Effect.logError('Error setting model on SDK', error)),
				)
			}

			if (isPermissionModeChangeEvent(change, input.sessionId)) {
				const mode = mapToSdkPermissionMode(change.value.permissions_mode)
				return input.sdkSession.controls.setPermissionMode(mode).pipe(
					Effect.tap(() =>
						Effect.logInfo('SDK permission mode updated successfully').pipe(
							Effect.annotateLogs({ sessionId: input.sessionId, mode }),
						),
					),
					Effect.catch((error) => Effect.logError('Error setting permission mode on SDK', error)),
				)
			}

			return Effect.void
		}),
	)
}

/**
 * The daemon stopped the run itself (GitHub refused the session's account): once `stopRequested`
 * completes, interrupt the agent and end its process, as a user's interrupt does. The run then
 * fails with the reason already recorded on its interrupt state.
 */
export function observeDaemonStopRequest(input: {
	readonly sessionId: string
	readonly stopRequested: Deferred.Deferred<void>
	readonly sdkSession: ClaudeSdkSession
}) {
	return Deferred.await(input.stopRequested).pipe(
		Effect.andThen(
			Effect.logInfo("Stopping the Claude SDK session at the daemon's request").pipe(
				Effect.andThen(
					input.sdkSession.controls.interrupt.pipe(
						Effect.catch((error) => Effect.logError('Error interrupting Claude SDK session', error)),
					),
				),
				Effect.ensuring(input.sdkSession.input.close),
				Effect.uninterruptible,
			),
		),
		Effect.annotateLogs({ sessionId: input.sessionId }),
	)
}
