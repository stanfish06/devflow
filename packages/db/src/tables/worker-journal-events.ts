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
		// Native JSON text preserves escaped NULs. API-authored events are already complete in conversation_events.
		payload: text(),
		delivered_at: timestamp({ withTimezone: true }),
	},
	(t) => [index('worker_journal_session_delivery_idx').on(t.session_id, t.delivered_at)],
)
