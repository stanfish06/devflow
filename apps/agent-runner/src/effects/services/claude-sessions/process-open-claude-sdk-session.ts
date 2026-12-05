import { Effect } from 'effect'

import { BrowserService } from '../browser/browser.service'
import { DaemonCollections } from '../daemon-collections/daemon-collections.service'
import { StreamProducerLiveForSession } from '../stream-producer/stream-producer.service'
import type { PreparedClaudeRun } from './prepare-claude-session'
import type { ClaudeSdkSession } from './sdk/claude-sdk-session.service'
import { observeDaemonStopRequest, observeLiveSessionControls } from './workflows/live-controls'
import { processClaudeEvents } from './workflows/process-events'

export const processOpenClaudeSdkSession = Effect.fn('claude.process_open_sdk_session')(function* (input: {
	readonly prepared: PreparedClaudeRun
	readonly sdkSession: ClaudeSdkSession
	readonly onResult?: Effect.Effect<void>
}) {
	const collections = yield* DaemonCollections
	const browser = yield* BrowserService
	const sessionId = input.prepared.session.id
	// The turn is over, so the agent no longer drives the task browser; the user's pane is free.
	const onResult = Effect.andThen(browser.turnEnded(sessionId), input.onResult ?? Effect.void)

	yield* observeLiveSessionControls({
		sessionId,
		workerRunId: input.prepared.session.worker_run_id,
		workerObservesStops: input.prepared.worker,
		collections,
		sdkSession: input.sdkSession,
		interruptState: input.prepared.interruptState,
	}).pipe(Effect.forkScoped)

	yield* observeDaemonStopRequest({
		sessionId,
		stopRequested: input.prepared.stopRequested,
		sdkSession: input.sdkSession,
	}).pipe(Effect.forkScoped)

	yield* processClaudeEvents({
		session: input.prepared.session,
		recoverWorkerTranscriptId: input.prepared.recoverWorkerTranscriptId,
		sdkSession: input.sdkSession,
		interruptState: input.prepared.interruptState,
		onResult,
	}).pipe(Effect.provide(StreamProducerLiveForSession({ sessionId })))
})
