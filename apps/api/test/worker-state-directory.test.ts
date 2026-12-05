import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { findWorkerStateDirectory, resolveWorkerStateDirectory } from '../src/devflow/worker-state-directory'

test('upgrades an existing directory in place and retains it across listener and credential changes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'devflow-directory-'))
	try {
		const db = 'postgresql://original@localhost:5432/electric'
		const hash = createHash('sha256')
			.update(JSON.stringify([db, '8700']))
			.digest('hex')
			.slice(0, 24)
		const legacy = join(root, hash)
		await mkdir(join(legacy, 'state'), { recursive: true })
		expect(await resolveWorkerStateDirectory(root, db, '8700')).toBe(legacy)
		expect(await resolveWorkerStateDirectory(root, db.replace('original', 'newlogin'), '8701')).toBe(legacy)
		const otherDb = db.replace('electric', 'other')
		const [first, second] = await Promise.all(
			['8701', '8702'].map((port) => resolveWorkerStateDirectory(root, otherDb, port)),
		)
		expect(first).toBe(second)
		expect(first).not.toBe(legacy)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('requires an explicit directory for an unmapped legacy store, and separates schema options', async () => {
	const root = await mkdtemp(join(tmpdir(), 'devflow-directory-'))
	try {
		const db = 'postgresql://user@localhost/project'
		const first = await resolveWorkerStateDirectory(root, db, '80')
		const scoped = await resolveWorkerStateDirectory(root, db + '?options=-csearch_path%3Dother', '80')
		expect(scoped).not.toBe(first)
		await mkdir(join(root, '0123456789abcdef01234567', 'state'), { recursive: true })
		const before = await readdir(root)
		const other = 'postgresql://new@localhost/elsewhere'
		expect(await findWorkerStateDirectory(root, other, '81')).toBeUndefined()
		await expect(resolveWorkerStateDirectory(root, other, '81')).rejects.toThrow('DEVFLOW_WORKER_STATE_DIR')
		expect(await readdir(root)).toEqual(before)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
