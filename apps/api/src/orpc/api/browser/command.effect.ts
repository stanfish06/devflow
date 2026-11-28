import { Effect } from 'effect'

import { getTaskWithEffectivePermissions } from '../../../db/task-auth'
import { BrowserRelay } from '../../../effects/services/browser-relay/browser-relay.service'
import { mapPostgresErrorToResponse } from '../../../effects/services/postgres/error-mapping'
import { PostgresDb } from '../../../effects/services/postgres/postgres-db.service'
import { taskBrowserHost } from '../../browser-access'
import { effectOrpcBaseOrganizationRequired } from '../../effect-base'
import { ORPCForbiddenError, ORPCNotFoundError } from '../../effect-errors'

/**
 * Driving a task's browser (starting it, browsing in it, taking it from the agent) is acting on
 * the task, so it takes edit access, the same access that lets a user prompt the task's sessions.
 */
export const browserCommandProcedure = effectOrpcBaseOrganizationRequired.browser.command.effect(function* ({
	input,
	context,
	errors,
}) {
	const postgres = yield* PostgresDb
	const relay = yield* BrowserRelay
	const { userId, organizationId } = context.auth
	const { taskId, command } = input

	const hostId = yield* Effect.gen(function* () {
		const task = yield* postgres.run(() =>
			getTaskWithEffectivePermissions(postgres.client, taskId, userId, organizationId),
		)
		if (task === null) return yield* new ORPCNotFoundError()
		if (task.effectivePermission !== 'edit') return yield* new ORPCForbiddenError()
		return yield* taskBrowserHost({ taskId, organizationId })
	}).pipe(Effect.catchTag('PostgresDbQueryError', (error) => mapPostgresErrorToResponse(error, errors)))
	if (hostId === null) return { delivered: false }

	const delivered = yield* relay
		.sendCommand(hostId, { taskId, command })
		.pipe(Effect.catchTag('BrowserRelayError', () => Effect.fail(errors.SERVICE_UNAVAILABLE())))
	// The pane sends input several times a second while the user works in it.
	const log = command.type === 'input' ? Effect.logDebug : Effect.logInfo
	yield* log('Task browser command sent').pipe(
		Effect.annotateLogs({ taskId, hostId, command: command.type, delivered }),
	)
	return { delivered }
})
