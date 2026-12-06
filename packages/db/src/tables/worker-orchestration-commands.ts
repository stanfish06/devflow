import { sql } from 'drizzle-orm'
import { index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

import { tasks } from './tasks'

/** A spawn receipt is also the parent's durable link to its child board task. */
export const workerOrchestrationCommands = pgTable(
	'worker_orchestration_commands',
	{
		parent_task_id: uuid()
			.notNull()
			.references(() => tasks.id, { onDelete: 'cascade' }),
		request_key: text().notNull(),
		operation: text().notNull().$type<'spawn' | 'prompt_queued' | 'prompt_resuming' | 'run_script'>(),
		// Retain the authorized ID and command key after an operator deletes the child.
		worker_id: uuid().notNull(),
		request_hash: text().notNull(),
		result_id: uuid().notNull(),
		pending_script: jsonb().$type<{
			organizationId: string
			ownerUserId: string
			projectId: string
			definitionJson: string
		}>(),
		script_due_at: timestamp({ withTimezone: true }),
		script_delivery_error: text(),
	},
	(t) => [
		primaryKey({ columns: [t.parent_task_id, t.request_key] }),
		index('worker_commands_parent_child_idx').on(t.parent_task_id, t.operation, t.worker_id),
		uniqueIndex('worker_commands_script_idx')
			.on(t.worker_id, t.result_id)
			.where(sql`${t.operation} = 'run_script'`),
		index('worker_commands_due_idx')
			.on(t.script_due_at)
			.where(sql`${t.script_due_at} IS NOT NULL`),
	],
)
