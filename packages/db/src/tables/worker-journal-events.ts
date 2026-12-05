import { sql } from 'drizzle-orm'
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

import { conversationEvents } from './conversation-events'
import { sessions } from './sessions'

// Keep native tool output out of the board's replicated conversation_events shape.
export const workerJournalEvents = pgTable(
	'worker_journal_events',
	{
		event_id: uuid()
			.primaryKey()
			.references(() => conversationEvents.id, { onDelete: 'cascade' }),
		session_id: uuid()
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		// JSON text preserves escaped NULs, which PostgreSQL jsonb cannot represent.
		payload: text().notNull(),
		delivered_at: timestamp({ withTimezone: true }),
	},
	(t) => [
		index('worker_journal_pending_idx')
			.on(t.session_id)
			.where(sql`${t.delivered_at} IS NULL`),
	],
)
