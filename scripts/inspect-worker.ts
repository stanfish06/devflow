import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const taskId = process.argv[2]
if (!taskId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(taskId)) {
	console.error('Usage: bun run scripts/inspect-worker.ts <board-task-uuid>')
	process.exit(2)
}

const override = process.env.DEVFLOW_WORKER_STATE_DIR
const root = override ?? join(process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'), 'workers')
const pattern = (override ? '' : '*/') + 'state/devflow-supervised-task-v1/*.sqlite'
let found = false
if (existsSync(root)) {
	for await (const file of new Bun.Glob(pattern).scan({ cwd: root, absolute: true })) {
		const db = new Database(file, { readonly: true })
		try {
			// Earlier supervisor databases may contain only the alarm and retry budget.
			if (!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'worker_identity'").get()) continue
			if (!db.query('SELECT 1 FROM worker_identity WHERE task_id = ?').get(taskId.toLowerCase())) continue
			found = true
			console.error(file)
			for (const { payload } of db
				.query<{ payload: string }, []>('SELECT payload FROM worker_transcript ORDER BY seq')
				.iterate()) {
				console.log(payload)
			}
		} finally {
			db.close()
		}
	}
}
if (!found) {
	console.error('No execution journal found for task ' + taskId + ' under ' + root)
	process.exitCode = 1
}
