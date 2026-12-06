import { createHash } from 'node:crypto'
import { chmod, mkdtemp, mkdir, rm, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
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

test('an existing pointer can be reused with a read-only mapping root', async () => {
	const root = await mkdtemp(join(tmpdir(), 'devflow-directory-'))
	try {
		const connection = 'postgresql://user@localhost/project'
		const target = await resolveWorkerStateDirectory(root, connection, '8700')
		await mkdir(join(target, 'state'), { recursive: true })
		await chmod(root, 0o500)
		// Detect even a transient candidate file when the test runner can bypass filesystem permissions.
		await utimes(root, 1000, 1000)
		expect(await resolveWorkerStateDirectory(root, connection, '8700')).toBe(target)
		expect((await stat(root)).mtimeMs).toBe(1_000_000)
		await writeFile(join(target, 'state', 'checkpoint'), '59')
	} finally {
		await chmod(root, 0o700)
		await rm(root, { recursive: true, force: true })
	}
})

test('a schema-specific connection cannot silently leave a pre-upgrade shared store', async () => {
	const root = await mkdtemp(join(tmpdir(), 'devflow-directory-'))
	try {
		const connection = 'postgresql://user@localhost:5432/project'
		const endpoint = ['localhost', '5432', '/project']
		const previousId = createHash('sha256').update(JSON.stringify(endpoint)).digest('hex').slice(0, 24)
		const previous = join(root, previousId)
		await mkdir(join(previous, 'state'), { recursive: true })
		await writeFile(join(previous, 'state', 'checkpoint'), '59')
		await writeFile(join(root, '.database-' + previousId), previousId)
		const before = await readdir(root)
		const tenant = connection + '?options=-csearch_path%3Dtenant'
		for (const lookup of [findWorkerStateDirectory, resolveWorkerStateDirectory]) {
			await expect(lookup(root, tenant, '8700')).rejects.toThrow('DEVFLOW_WORKER_STATE_DIR')
		}
		expect(await readdir(root)).toEqual(before)
		expect(await resolveWorkerStateDirectory(root, connection, '8701')).toBe(previous)

		// An explicit mapping for this schema takes precedence over the ambiguous older pointer.
		const tenantId = createHash('sha256')
			.update(JSON.stringify([...endpoint, ['options', '-csearch_path=tenant']]))
			.digest('hex')
			.slice(0, 24)
		await writeFile(join(root, '.database-' + tenantId), previousId)
		const selected = await resolveWorkerStateDirectory(root, tenant, '8701')
		expect(await readFile(join(selected, 'state', 'checkpoint'), 'utf8')).toBe('59')
		await expect(resolveWorkerStateDirectory(root, connection + '?schema=another', '8701')).rejects.toThrow(
			'DEVFLOW_WORKER_STATE_DIR',
		)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
