import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
const stackName = /^[0-9a-f]{24}$/

function directoryNames(root: string, connection: string, port: string) {
	const database = new URL(connection)
	database.password = ''
	const legacy = join(root, digest([database.href, port]))
	const endpoint = [database.hostname, database.port || '5432', database.pathname]
	const selectors = [...database.searchParams]
		.filter(([key]) => ['schema', 'search_path', 'options'].includes(key))
		.sort()
	// An explicit empty selector distinguishes a new default-schema mapping from an older shared pointer.
	const identity = digest([...endpoint, ...(selectors.length ? selectors : [null])])
	return {
		legacy,
		identity,
		scoped: selectors.length > 0,
		pointer: join(root, '.database-' + identity),
		previousPointer: join(root, '.database-' + digest(endpoint)),
	}
}

async function readPointer(root: string, path: string) {
	try {
		const name = await readFile(path, 'utf8')
		if (!stackName.test(name)) throw new Error('Invalid worker state directory in ' + path)
		return join(root, name)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		return undefined
	}
}

async function mappedDirectory(root: string, names: ReturnType<typeof directoryNames>) {
	const current = await readPointer(root, names.pointer)
	if (current) return current
	const shared = await readPointer(root, names.previousPointer)
	if (!shared || !names.scoped) return shared
	// The oldest layout's URL-and-port path includes the schema selector. An old pointer to that exact
	// path is attributable to this connection. An endpoint-only directory could belong to any schema.
	if (shared === names.legacy) return shared
	throw new Error(
		'The existing worker store at ' +
			shared +
			' has no schema identity. Select the intended stack path with DEVFLOW_WORKER_STATE_DIR.',
	)
}

async function legacyDirectory(path: string) {
	try {
		if ((await stat(join(path, 'state'))).isDirectory()) return path
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	return undefined
}

// A fixture or inspector must never create a fresh directory while looking for an existing journal.
export async function findWorkerStateDirectory(root: string, connection: string, port: string) {
	const names = directoryNames(root, connection, port)
	return (await mappedDirectory(root, names)) ?? (await legacyDirectory(names.legacy))
}

export async function resolveWorkerStateDirectory(root: string, connection: string, port: string) {
	const names = directoryNames(root, connection, port)
	const mapped = await mappedDirectory(root, names)
	if (mapped) return mapped
	await mkdir(root, { recursive: true, mode: 0o700 })
	const legacy = await legacyDirectory(names.legacy)
	if (!legacy) {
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
	const candidate = names.pointer + '-' + randomUUID()
	await writeFile(candidate, legacy ? basename(legacy) : names.identity, { mode: 0o600, flag: 'wx' })
	try {
		await link(candidate, names.pointer)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	} finally {
		await unlink(candidate)
	}
	const target = await readPointer(root, names.pointer)
	if (!target) throw new Error('Worker state directory mapping disappeared: ' + names.pointer)
	return target
}
