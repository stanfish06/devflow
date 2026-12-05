import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

// Keep the original SQLite directory on upgrade. Future API listener or login changes reuse the recorded name.
export async function resolveWorkerStateDirectory(root: string, connection: string, port: string) {
	const database = new URL(connection)
	database.password = ''
	const legacy = digest(JSON.stringify([database.href, port]))
	const identity = digest(JSON.stringify([database.hostname, database.port || '5432', database.pathname]))
	const pointer = join(root, '.database-' + identity)
	const readTarget = async () => {
		const target = await readFile(pointer, 'utf8')
		if (!/^[0-9a-f]{24}$/.test(target)) throw new Error('Invalid worker state directory in ' + pointer)
		return join(root, target)
	}
	await mkdir(root, { recursive: true, mode: 0o700 })
	try {
		return await readTarget()
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	let target = identity
	try {
		if ((await stat(join(root, legacy, 'state'))).isDirectory()) target = legacy
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	// Publish a complete pointer exclusively even when two API processes start concurrently.
	const candidate = pointer + '-' + randomUUID()
	await writeFile(candidate, target, { mode: 0o600, flag: 'wx' })
	try {
		await link(candidate, pointer)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	} finally {
		await unlink(candidate)
	}
	return readTarget()
}
