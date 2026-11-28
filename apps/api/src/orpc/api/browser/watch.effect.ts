import { Effect } from 'effect'

import { getTaskWithEffectivePermissions } from '../../../db/task-auth'
import { BrowserRelay } from '../../../effects/services/browser-relay/browser-relay.service'
import { mapPostgresErrorToResponse } from '../../../effects/services/postgres/error-mapping'
import { PostgresDb } from '../../../effects/services/postgres/postgres-db.service'
import { streamToEventIterator } from '../../../lib/event-iterator'
import { effectOrpcBaseOrganizationRequired } from '../../effect-base'
import { ORPCNotFoundError } from '../../effect-errors'

/** Anyone who can see the task may watch its browser. */
export const watchBrowserProcedure = effectOrpcBaseOrganizationRequired.browser.watch.effect(function* ({
	input,
	context,
	errors,
}) {
	const postgres = yield* PostgresDb
	const relay = yield* BrowserRelay
	const { userId, organizationId } = context.auth

	const task = yield* postgres
		.run(() => getTaskWithEffectivePermissions(postgres.client, input.taskId, userId, organizationId))
		.pipe(Effect.catchTag('PostgresDbQueryError', (error) => mapPostgresErrorToResponse(error, errors)))
	if (task === null) return yield* new ORPCNotFoundError()

	yield* Effect.logDebug('Watching the task browser').pipe(Effect.annotateLogs({ taskId: input.taskId, userId }))
	return yield* streamToEventIterator(relay.watchTask(input.taskId))
})
