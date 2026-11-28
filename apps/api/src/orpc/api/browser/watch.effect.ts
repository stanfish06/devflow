import type { BrowserEvent, BrowserStatus } from '@devflow/api-contract/lib/browser'
import { Duration, Effect, Stream } from 'effect'

import { getTaskWithEffectivePermissions } from '../../../db/task-auth'
import { BrowserRelay } from '../../../effects/services/browser-relay/browser-relay.service'
import { mapPostgresErrorToResponse } from '../../../effects/services/postgres/error-mapping'
import { PostgresDb } from '../../../effects/services/postgres/postgres-db.service'
import { streamToEventIterator } from '../../../lib/event-iterator'
import { taskHostOnline } from '../../browser-access'
import { effectOrpcBaseOrganizationRequired } from '../../effect-base'
import { ORPCNotFoundError } from '../../effect-errors'

/** How often a watch checks whether the task's host is still online (daemons beat every 15 s). */
export const BROWSER_HOST_CHECK_INTERVAL = Duration.seconds(15)

/**
 * Anyone who can see the task may watch its browser. Every status the watcher gets says whether
 * the task's host is online; when that changes, the watcher gets the last status again with the
 * new answer, so the pane can say the browser's machine is offline rather than show a stale page.
 */
export const watchBrowserProcedure = effectOrpcBaseOrganizationRequired.browser.watch.effect(function* ({
	input,
	context,
	errors,
}) {
	const postgres = yield* PostgresDb
	const relay = yield* BrowserRelay
	const { userId, organizationId } = context.auth
	const { taskId } = input

	const task = yield* postgres
		.run(() => getTaskWithEffectivePermissions(postgres.client, taskId, userId, organizationId))
		.pipe(Effect.catchTag('PostgresDbQueryError', (error) => mapPostgresErrorToResponse(error, errors)))
	if (task === null) return yield* new ORPCNotFoundError()

	const checkHost = taskHostOnline({ taskId, organizationId })
	let hostOnline = yield* checkHost.pipe(
		Effect.catchTag('PostgresDbQueryError', (error) => mapPostgresErrorToResponse(error, errors)),
	)
	/** The last status sent, which a change of host goes out with again; null before the first. */
	let last: BrowserStatus | null = null
	const withHost = (status: BrowserStatus): BrowserStatus => ({ ...status, hostOnline })

	const relayed = relay.watchTask(taskId).pipe(
		Stream.map((event): BrowserEvent => {
			if (event.type !== 'status') return event
			last = event.status
			return { ...event, status: withHost(event.status) }
		}),
	)
	const hostChanges = Stream.tick(BROWSER_HOST_CHECK_INTERVAL).pipe(
		Stream.drop(1),
		Stream.mapEffect(() =>
			checkHost.pipe(
				Effect.map((online): BrowserEvent | null => {
					if (online === hostOnline) return null
					hostOnline = online
					return last === null ? null : { type: 'status', taskId, status: withHost(last) }
				}),
				// A failed check keeps the last answer; the next one tries again.
				Effect.catchCause((cause) =>
					Effect.logDebug('Could not check whether the task browser host is online').pipe(
						Effect.annotateLogs({ taskId, cause }),
						Effect.as(null),
					),
				),
			),
		),
		Stream.filter((event): event is BrowserEvent => event !== null),
	)

	yield* Effect.logDebug('Watching the task browser').pipe(Effect.annotateLogs({ taskId, userId, hostOnline }))
	return yield* streamToEventIterator(Stream.merge(relayed, hostChanges, { haltStrategy: 'left' }))
})
