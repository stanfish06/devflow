import { sql } from 'drizzle-orm'

import type { PostgresTransaction } from '../effects/services/postgres/postgres-db.service'

// A new task has no row to lock. Serialize draft saves and launches for its UUID until commit.
export function lockTaskId(transaction: PostgresTransaction, taskId: string) {
	return transaction.query(
		transaction.client.execute(
			sql`SELECT pg_advisory_xact_lock(hashtextextended(${'devflow.task.create:' + taskId.toLowerCase()}, 0))`,
		),
	)
}
