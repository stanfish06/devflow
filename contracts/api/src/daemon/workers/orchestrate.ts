import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'

const key = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.describe('A stable logical key for replaying this request within the parent task')
const prompt = z.string().trim().min(1).max(64_000)
const workerId = z.uuid()
export const WorkerSpawnSchema = z.object({ kind: z.literal('spawn'), key, prompt })
export const WorkerPromptSchema = z.object({ kind: z.literal('prompt'), key, workerId, prompt })
export const WorkerRunScriptSchema = z.object({
	kind: z.literal('run_script'),
	key,
	workerId: workerId.optional(),
	source: z.string().min(1).max(65_536),
	input: z.json().optional(),
	onInterrupt: z.enum(['pause', 'retry']).optional(),
})
export const WorkerResumeScriptSchema = z.object({
	kind: z.literal('resume_script'),
	workerId: workerId.optional(),
	jobId: z.uuid(),
})
export const WorkerStatusSchema = z.object({
	kind: z.literal('status'),
	workerId: workerId.optional(),
	jobId: z.uuid().optional(),
	after: z.number().int().nonnegative().optional().describe('Exclusive checkpoint version, starting at 0'),
	afterJobId: z.uuid().optional().describe('Exclusive job ID cursor when listing jobs without a jobId'),
})
export const WorkerListSchema = z.object({
	kind: z.literal('list'),
	after: z.uuid().optional().describe('Exclusive child worker ID cursor'),
})
export const WorkerActionSchema = z.discriminatedUnion('kind', [
	WorkerSpawnSchema,
	WorkerPromptSchema,
	WorkerRunScriptSchema,
	WorkerResumeScriptSchema,
	WorkerStatusSchema,
	WorkerListSchema,
])
export type WorkerAction = z.infer<typeof WorkerActionSchema>

const WorkerSummarySchema = z.object({
	workerId,
	sessionId: z.uuid(),
	name: z.string(),
	workerState: z.string(),
	agentStatus: z.string(),
})

export const WorkerResponseSchema = z.object({
	workerId,
	sessionId: z.uuid().optional(),
	jobId: z.uuid().optional(),
	workerState: z.string().nullable().optional(),
	agentStatus: z.string().optional(),
	lastReply: z.string().nullable().optional(),
	delivery: z.enum(['queued', 'resuming']).optional(),
	scripts: z.json().optional(),
	workers: z.array(WorkerSummarySchema).optional(),
	next: z.uuid().nullable().optional(),
})
export type WorkerResponse = z.infer<typeof WorkerResponseSchema>
export const orchestrateWorkersContract = contractBuilder
	.input(z.object({ sessionId: z.uuid(), action: WorkerActionSchema }))
	.output(WorkerResponseSchema)
	.errors({ CONFLICT: { status: 409 } })
