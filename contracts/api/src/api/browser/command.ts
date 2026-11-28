import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'
import { BrowserCommandSchema } from '../../lib/browser'

export const BrowserCommandInputSchema = z.object({
	taskId: z.uuidv7(),
	command: BrowserCommandSchema,
})

export const BrowserCommandOutputSchema = z.object({
	/** False when no daemon was listening for the task's host, so nothing will happen. */
	delivered: z.boolean(),
})

/** Sends a user command to the daemon that runs the task: the host of its most recent session. */
export const browserCommandContract = contractBuilder
	.input(BrowserCommandInputSchema)
	.output(BrowserCommandOutputSchema)
