import { LaunchableCodingAgentZodSchema } from '@devflow/schemas/coding-agent'
import { sessionCommand } from '@devflow/session-sdk-sessions'
import { Effect } from 'effect'

import type { DaemonServices } from '@/agents/claudecode/types'
import { parseSessionForExecution, runSession, type SessionContinuationKind } from '@/agents/shared/run-session'
import type { SessionChangeMessage } from '@/collections/types'
import { closeCodexAppServer } from '@/devflow/codex-app-server'
import { ClaudeSessions } from '@/effects/services/claude-sessions/claude-sessions.service'
import logger from '@/logger'
import { workerRunContext } from '@/orpc/worker-run'

/**
 * Determine if we should treat an event as a session continuation
 */
export function shouldContinueSession(change: SessionChangeMessage) {
	if (sessionCommand(change)?.kind !== 'continue') return false
	logger.info(
		`${change.type === 'insert' ? 'Insert' : 'Update'} for session ${change.value.id} synced with status resuming`,
	)
	return true
}

/**
 * Only a synchronized update carrying the prior row proves `lost → resuming`. An insert already in
 * `resuming` has no such evidence, so it stays an ordinary continuation.
 */
export function continuationKindFor(change: SessionChangeMessage): SessionContinuationKind {
	const command = sessionCommand(change)
	return command?.kind === 'continue' ? command.resume : 'ordinary'
}

/**
 * Handler for when a session should be continued.
 * Receives DaemonServices via dependency injection from subscriptions.ts.
 */
export function handleContinueSession(change: SessionChangeMessage, services: DaemonServices) {
	return workerRunContext.run(change.value.worker_run_id ?? change.value.id, () =>
		handleContinueSessionRun(change, services),
	)
}

async function handleContinueSessionRun(change: SessionChangeMessage, services: DaemonServices) {
	let session = change.value
	if (services.automationTargetSessionId !== undefined && session.id !== services.automationTargetSessionId) return

	// Parse the agent against the set the daemon can actually run. Anything outside it — opencode
	// today — is rejected until its execution path lands.
	const launchableAgent = LaunchableCodingAgentZodSchema.safeParse(session.coding_agent)
	if (!launchableAgent.success) {
		logger.error(
			`Coding agent ${session.coding_agent} is not supported for continuing sessions yet (session ${session.id})`,
		)
		await services.orpc.sessions.update({
			sessionId: session.id,
			status: 'failed',
			errorMessage: `The ${session.coding_agent} coding agent is not currently supported.`,
		})
		return
	}

	// Claude resumes through its provider session ID; Codex starts a new thread when none is stored.
	const worker =
		!!session.worker_run_id ||
		(!!session.task_id && services.collections.tasks.get(session.task_id)?.worker_session_id === session.id)
	const journalRequested =
		session.worker_recovery_run_id != null && session.worker_recovery_run_id === session.worker_run_id
	if (worker && (!session.coding_agent_session_id || journalRequested)) {
		try {
			const { prompt } = await services.orpc.workers.recoveryContext({ sessionId: session.id })
			session = { ...session, prompt }
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			await services.orpc.sessions.update({
				sessionId: session.id,
				status: 'failed',
				errorReason: 'start_failed',
				errorMessage: 'Could not recover worker context: ' + message,
			})
			return
		}
	}
	if (!worker && launchableAgent.data === 'claude' && !session.coding_agent_session_id) {
		logger.error(`Unable to continue session ${session.id} - no coding_agent_session_id is available`)
		await services.orpc.sessions.update({
			sessionId: session.id,
			status: 'failed',
			errorMessage: 'Unable to locate coding agent session ID.',
			errorReason: 'start_failed',
		})
		return
	}

	const markSessionRunningBeforeDelivery = async () => {
		await services.orpc.sessions.update({
			sessionId: session.id,
			status: 'running',
		})
	}
	// Fold sessions fail in their executor without being marked running.
	if (launchableAgent.data === 'fold') {
		const typedSession = parseSessionForExecution(session)
		if (!typedSession) {
			logger.error({ sessionId: session.id }, 'Received an invalid session from the sync collection')
			await services.orpc.sessions.update({
				sessionId: session.id,
				status: 'failed',
				errorMessage: 'Session data could not be validated before continuation.',
			})
			return
		}
		await runSession({
			session: typedSession,
			resumeSessionId: session.id,
			services,
			execute: services.executors.fold,
		})
		return
	}

	if (launchableAgent.data === 'claude' && !worker) {
		const outcome = await services.daemonRuntime.runPromise(
			Effect.gen(function* () {
				const claudeSessions = yield* ClaudeSessions
				return yield* claudeSessions.deliverFollowUpMessage({
					sessionId: session.id,
					prompt: session.prompt ?? '',
				})
			}),
		)
		if (outcome === 'accepted') {
			logger.info(`Sent follow-up message to live Claude session ${session.id}`)
			return
		}
		logger.info({ sessionId: session.id, outcome }, 'Live Claude send unavailable; falling back to resume')
	}

	// A lost update may already be stale in the collection. The recovery command itself proves
	// the old turn was abandoned, so replace its process before delivering the new prompt.
	if (launchableAgent.data === 'codelayer' && continuationKindFor(change) === 'lost-resume') {
		await closeCodexAppServer(session.id)
	}
	// Update status to running before continuing through a persisted resume.
	await markSessionRunningBeforeDelivery()
	logger.info(`Marked session ${session.id} as running and continuing`)

	// Dispatch based on coding_agent
	const typedSession = parseSessionForExecution(session)
	if (!typedSession) {
		logger.error({ sessionId: session.id }, 'Received an invalid session from the sync collection')
		await services.orpc.sessions.update({
			sessionId: session.id,
			status: 'failed',
			errorMessage: 'Session data could not be validated before continuation.',
		})
		return
	}
	if (launchableAgent.data === 'codelayer') {
		await runSession({
			session: typedSession,
			resumeSessionId: session.id,
			services,
			execute: services.executors.codelayer,
		})
	} else {
		await runSession({
			session: typedSession,
			resumeSessionId: session.coding_agent_session_id ?? undefined,
			services,
			execute: services.executors.claude,
		})
	}
}
