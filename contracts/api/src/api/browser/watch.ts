import { eventIterator } from '@orpc/contract'
import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'
import { BrowserEventSchema } from '../../lib/browser'

export const WatchBrowserInputSchema = z.object({
	taskId: z.uuidv7(),
})

/**
 * Live status and screencast frames of a task's browser, as server-sent events. The first event is
 * always the task's last known status (`stopped` when none is known), so a watcher can render
 * before any frame arrives.
 */
export const watchBrowserContract = contractBuilder
	.input(WatchBrowserInputSchema)
	.output(eventIterator(BrowserEventSchema))
