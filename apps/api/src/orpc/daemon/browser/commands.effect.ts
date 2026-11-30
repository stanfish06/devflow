import { Effect } from 'effect'

import { BrowserRelay } from '../../../effects/services/browser-relay/browser-relay.service'
import { streamToEventIterator } from '../../../lib/event-iterator'
import { effectOrpcDaemonBase } from '../../effect-base'

/**
 * The long-lived stream of user commands for the authenticated host's task browsers. A daemon
 * opens it when it starts and after every reconnect, naming the browsers it still runs: the rest of
 * the host's browsers read as stopped from then on, since a daemon that restarted runs none of them.
 */
export const browserCommandsProcedure = effectOrpcDaemonBase.browser.commands.effect(function* ({ input, context }) {
	const relay = yield* BrowserRelay
	const { hostId } = context.auth
	const live = input?.liveTaskIds ?? []
	// Losing the clear costs only stale statuses until they expire; the commands matter more.
	const cleared = yield* relay
		.clearHost(hostId, live)
		.pipe(
			Effect.catchTag('BrowserRelayError', (error) =>
				Effect.logWarning('Could not clear the host task browser statuses').pipe(
					Effect.annotateLogs({ hostId, cause: error.cause }),
					Effect.as([]),
				),
			),
		)
	yield* Effect.logInfo('Daemon subscribed to task browser commands').pipe(
		Effect.annotateLogs({ hostId, live: live.length, cleared: cleared.length }),
	)
	return yield* streamToEventIterator(relay.subscribeHost(hostId))
})
