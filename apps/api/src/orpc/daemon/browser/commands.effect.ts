import { Effect } from 'effect'

import { BrowserRelay } from '../../../effects/services/browser-relay/browser-relay.service'
import { streamToEventIterator } from '../../../lib/event-iterator'
import { effectOrpcDaemonBase } from '../../effect-base'

/** The long-lived stream of user commands for the authenticated host's task browsers. */
export const browserCommandsProcedure = effectOrpcDaemonBase.browser.commands.effect(function* ({ context }) {
	const relay = yield* BrowserRelay
	yield* Effect.logInfo('Daemon subscribed to task browser commands').pipe(
		Effect.annotateLogs({ hostId: context.auth.hostId }),
	)
	return yield* streamToEventIterator(relay.subscribeHost(context.auth.hostId))
})
