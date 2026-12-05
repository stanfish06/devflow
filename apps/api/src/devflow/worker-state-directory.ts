import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)
const stackName = /^[0-9a-f]{24}$/

function directoryNames(root: string, connection: string, port: string) {
	const database = new URL(connection)
	database.password = ''
	const legacy = digest(JSON.stringify([database.href, port]))
	const selectors = [...database.searchParams]
		.filter(([key]) => ['schema', 'search_path', 'options'].includes(key))
		.sort()
	const identity = digest(
		JSON.stringify([database.hostname, database.port || '5432', database.pathname, ...selectors]),
	)
	return { legacy, identity, pointer: join(root, '.database-' + identity) }
}

async function readPointer(root: string, path: string) {
	const name = await readFile(path, 'utf8')
	if (!stackName.test(name)) throw new Error('Invalid worker state directory in ' + path)
	return join(root, name)
}

// A fixture or inspector must never create a fresh directory while looking for an existing journal.
export async function findWorkerStateDirectory(root: string, connection: string, port: string) {
	const { pointer, legacy } = directoryNames(root, connection, port)
	try {
		return await readPointer(root, pointer)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	try {
		if ((await stat(join(root, legacy, 'state'))).isDirectory()) return join(root, legacy)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	return undefined
}

export async function resolveWorkerStateDirectory(root: string, connection: string, port: string) {
	await mkdir(root, { recursive: true, mode: 0o700 })
	const { identity, pointer } = directoryNames(root, connection, port)
	const existing = await findWorkerStateDirectory(root, connection, port)
	if (!existing) {
		const entries = await readdir(root, { withFileTypes: true })
		const known = await Promise.all(
			entries
				.filter((e) => /^\.database-[0-9a-f]{24}$/.test(e.name))
				.map((e) => readPointer(root, join(root, e.name))),
		)
		const orphan = entries.find(
			(e) => e.isDirectory() && stackName.test(e.name) && !known.includes(join(root, e.name)),
		)
		if (orphan)
			throw new Error(
				'Found an unmapped worker store at ' +
					join(root, orphan.name) +
					'. Select the intended stack path with DEVFLOW_WORKER_STATE_DIR.',
			)
	}
	// Publish the legacy mapping atomically even when two API processes boot together.
	const candidate = pointer + '-' + randomUUID()
	await writeFile(candidate, existing ? basename(existing) : identity, { mode: 0o600, flag: 'wx' })
	try {
		await link(candidate, pointer)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	} finally {
		await unlink(candidate)
	}
	return readPointer(root, pointer)
}
