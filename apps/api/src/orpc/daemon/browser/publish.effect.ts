import { Effect } from 'effect'

import { BrowserRelay } from '../../../effects/services/browser-relay/browser-relay.service'
import { mapPostgresErrorToResponse } from '../../../effects/services/postgres/error-mapping'
import { hostRunsTask } from '../../browser-access'
import { effectOrpcDaemonBase } from '../../effect-base'
import { ORPCNotFoundError } from '../../effect-errors'

/**
 * A host publishes only the browsers of tasks it runs a session of. A foreign task reads as not
 * found rather than forbidden: the daemon treats any 403 as a revoked token and shuts down.
 */
export const publishBrowserEventsProcedure = effectOrpcDaemonBase.browser.publish.effect(function* ({
	input,
	context,
	errors,
}) {
	const relay = yield* BrowserRelay
	const { hostId, organizationId } = context.auth

	const taskIds = [...new Set(input.events.map((event) => event.taskId))]
	const allowed = yield* Effect.forEach(taskIds, (taskId) => hostRunsTask({ taskId, hostId, organizationId }), {
		concurrency: 'unbounded',
	}).pipe(Effect.catchTag('PostgresDbQueryError', (error) => mapPostgresErrorToResponse(error, errors)))
	const foreign = taskIds.filter((_, index) => !allowed[index])
	if (foreign.length > 0) {
		yield* Effect.logWarning('A host published the browser of a task it does not run').pipe(
			Effect.annotateLogs({ hostId, taskIds: foreign }),
		)
		return yield* new ORPCNotFoundError()
	}

	yield* Effect.forEach(input.events, (event) => relay.publish(hostId, event), { discard: true }).pipe(
		Effect.catchTag('BrowserRelayError', () => Effect.fail(errors.SERVICE_UNAVAILABLE())),
	)
	return {}
})
