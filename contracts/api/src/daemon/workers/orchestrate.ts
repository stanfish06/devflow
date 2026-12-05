import z from 'zod/v4'

import { contractBuilder } from '../../contract-builder'

const postgresText = z.string().refine((text) => !text.includes('\0'), 'Text must not contain a NUL character')
const key = postgresText
	.trim()
	.min(1)
	.max(256)
	.describe('A stable logical key for replaying this request within the parent task')
const prompt = postgresText.trim().min(1).max(64_000)
const uuid = z.uuid().toLowerCase()
const workerId = uuid
export const WorkerSpawnSchema = z.object({ kind: z.literal('spawn'), key, prompt })
// Keep the input spelling for legacy request hashes. The server canonicalizes the durable target.
export const WorkerPromptSchema = z.object({ kind: z.literal('prompt'), key, workerId: z.uuid(), prompt })
export const WorkerRunScriptSchema = z.object({
	kind: z.literal('run_script'),
	key,
	workerId: z.uuid().optional(),
	source: z.string().min(1).max(65_536),
	input: z.json().optional(),
	onInterrupt: z.enum(['pause', 'retry']).optional(),
})
export const WorkerResumeScriptSchema = z.object({
	kind: z.literal('resume_script'),
	workerId: workerId.optional(),
	jobId: uuid,
})
export const WorkerStatusSchema = z.object({
	kind: z.literal('status'),
	workerId: workerId.optional(),
	jobId: uuid.optional(),
	after: z.number().int().nonnegative().optional().describe('Exclusive checkpoint version, starting at 0'),
	afterJobId: uuid.optional().describe('Exclusive job ID cursor when listing jobs without a jobId'),
	slice: z
		.object({
			field: z.enum(['state', 'output', 'result']),
			version: z.number().int().positive().optional().describe('Checkpoint version for state or output'),
			offset: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe('Offset in UTF-16 code units of serialized JSON'),
		})
		.optional(),
})
export const WorkerListSchema = z.object({
	kind: z.literal('list'),
	after: uuid.optional().describe('Exclusive child worker ID cursor'),
})
export const WorkerActionSchema = z
	.discriminatedUnion('kind', [
		WorkerSpawnSchema,
		WorkerPromptSchema,
		WorkerRunScriptSchema,
		WorkerResumeScriptSchema,
		WorkerStatusSchema,
		WorkerListSchema,
	])
	.superRefine((action, ctx) => {
		if (action.kind !== 'status') return
		if (action.slice && (!action.jobId || action.after !== undefined || action.afterJobId !== undefined)) {
			ctx.addIssue({
				code: 'custom',
				path: ['slice'],
				message: 'Provide jobId and omit page cursors when reading a value slice.',
			})
		}
		if (action.slice && (action.slice.field === 'result') === (action.slice.version !== undefined)) {
			ctx.addIssue({
				code: 'custom',
				path: ['slice', 'version'],
				message: 'A checkpoint state or output requires its version. A final result uses only the job ID.',
			})
		}
		if (!action.jobId && action.after !== undefined)
			ctx.addIssue({
				code: 'custom',
				path: ['after'],
				message: 'Provide jobId when requesting checkpoint history.',
			})
		if (action.jobId && action.afterJobId !== undefined)
			ctx.addIssue({
				code: 'custom',
				path: ['afterJobId'],
				message: 'Use afterJobId only when listing jobs without a jobId.',
			})
	})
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
	.input(z.object({ sessionId: uuid, action: WorkerActionSchema }))
	.output(WorkerResponseSchema)
	.errors({ CONFLICT: { status: 409 } })
