import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'
import { BrowserEventSchema } from '../../lib/browser'

export const PublishBrowserEventsInputSchema = z.object({
	events: z.array(BrowserEventSchema).min(1).max(64),
})

export const PublishBrowserEventsOutputSchema = z.object({})

/** Status changes and screencast frames of this host's task browsers, fanned out to their watchers. */
export const publishBrowserEventsContract = contractBuilder
	.input(PublishBrowserEventsInputSchema)
	.output(PublishBrowserEventsOutputSchema)
