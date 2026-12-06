import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'

export const workerRecoveryContextContract = contractBuilder
	.input(z.object({ sessionId: z.uuid() }))
	.output(z.object({ prompt: z.string() }))
