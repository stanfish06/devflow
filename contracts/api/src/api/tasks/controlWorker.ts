import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'

export const controlWorkerContract = contractBuilder
	.input(z.object({ taskId: z.uuid(), action: z.enum(['pause', 'resume', 'kill']) }))
	.output(z.object({ success: z.literal(true), transactionId: z.string() }))
