import { eventIterator } from '@orpc/contract'
import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'
import { BrowserHostCommandSchema } from '../../lib/browser'

/** A daemon runs at most this many task browsers' worth of ids in one request. */
export const BROWSER_LIVE_TASKS_MAX = 256

export const BrowserCommandsInputSchema = z
	.object({
		/**
		 * The tasks whose browsers this daemon runs now (starting, running or crashed). Every other
		 * status the API remembers for this host is cleared, so after a daemon restart its watchers
		 * read every browser as stopped. Absent: clear them all.
		 */
		liveTaskIds: z.array(z.uuid()).max(BROWSER_LIVE_TASKS_MAX).optional(),
	})
	.optional()

/**
 * The users' browser commands for the authenticated host's tasks, as server-sent events. Opening
 * the stream first clears the statuses of the host's browsers that are no longer live.
 */
export const browserCommandsContract = contractBuilder
	.input(BrowserCommandsInputSchema)
	.output(eventIterator(BrowserHostCommandSchema))
