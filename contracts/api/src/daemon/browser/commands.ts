import { eventIterator } from '@orpc/contract'
import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'
import { BrowserHostCommandSchema } from '../../lib/browser'

export const BrowserCommandsInputSchema = z.object({}).optional()

/** The users' browser commands for the authenticated host's tasks, as server-sent events. */
export const browserCommandsContract = contractBuilder
	.input(BrowserCommandsInputSchema)
	.output(eventIterator(BrowserHostCommandSchema))
