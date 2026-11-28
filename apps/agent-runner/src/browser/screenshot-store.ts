/**
 * The agent's browser screenshots, kept as task artifacts. Each one is written into the task's
 * artifact storage as `browser/<session>/<NNN>-<page>.jpg` and uploaded like any other binary
 * artifact, so the thread can show it from a markdown reference instead of storing its bytes:
 *
 *   browser/a1b2c3/004-signup.jpg     a1b2c3: the last 6 hex digits of the session id
 *                                     004: the session's 4th screenshot; signup: the page's path
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getArtifactStoragePath } from '@/lib/artifact-paths'
import { computeSha256Hash } from '@/lib/artifact-sync-utils'
import type { ISyncManager } from '@/lib/sync-service-types'
import logger from '@/logger'

/** The artifact folder that holds screenshots; the web groups it apart from the documents. */
export const SCREENSHOT_FOLDER = 'browser'

const PAGE_SLUG_MAX_CHARS = 40
const SEQUENCE_PATTERN = /^(\d+)-/
/** How many taken names a save skips before it gives up (two saves racing for one number). */
const MAX_NAME_ATTEMPTS = 50

export interface ScreenshotInput {
	readonly taskId: string
	readonly sessionId: string
	readonly jpeg: Uint8Array
	/** The page the screenshot shows; its path names the file. */
	readonly pageUrl: string
}

export interface SavedScreenshot {
	/** The artifact's file name, relative to the task's artifact directory. */
	readonly fileName: string
	/** The path the agent and the thread use: `.devflow/tasks/<slug>/browser/…` when the slug is known. */
	readonly artifactPath: string
	/** False when the upload failed; the file is still on disk, where a later artifact sync finds it. */
	readonly uploaded: boolean
}

export interface ScreenshotStore {
	save(input: ScreenshotInput): Promise<SavedScreenshot>
}

export interface ScreenshotStoreOptions {
	/** Uploads the file as an S3-backed task artifact; null keeps it on disk only. */
	readonly uploader: Pick<ISyncManager, 'uploadS3Artifact'> | null
	/** The task's slug, read at save time since it can sync after the session starts. */
	readonly taskSlug: () => string | null
	/** The task's artifact storage directory (tests point it elsewhere). */
	readonly storagePath?: (taskId: string) => string
}

/** The session's folder: the last 6 hex digits of its id, as the sidebar shows them. */
export function sessionShort(sessionId: string): string {
	const hex = sessionId.toLowerCase().replace(/[^0-9a-f]/g, '')
	if (hex.length >= 6) return hex.slice(-6)
	return (
		sessionId
			.toLowerCase()
			.replace(/[^a-z0-9]/g, '')
			.slice(-6) || 'session'
	)
}

/** A file-name word for the page: its path (`/account/signup` is `account-signup`), else `home`. */
export function pageSlug(pageUrl: string): string {
	let path = ''
	try {
		const url = new URL(pageUrl)
		if (url.protocol === 'about:') return 'blank'
		path = url.pathname
	} catch {
		path = ''
	}
	const slug = path
		.toLowerCase()
		.replace(/\.[a-z0-9]+$/, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, PAGE_SLUG_MAX_CHARS)
		.replace(/-+$/, '')
	return slug || 'home'
}

/** The session's next number: one past the highest already in its folder. */
async function nextSequence(directory: string): Promise<number> {
	const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return [] as string[]
		throw error
	})
	let highest = 0
	for (const name of names) {
		const sequence = Number(SEQUENCE_PATTERN.exec(name)?.[1] ?? 0)
		if (sequence > highest) highest = sequence
	}
	return highest + 1
}

/** Saves into one folder run one at a time, so each takes its own number. */
const folderQueues = new Map<string, Promise<unknown>>()

function inFolderQueue<A>(directory: string, task: () => Promise<A>): Promise<A> {
	const previous = folderQueues.get(directory) ?? Promise.resolve()
	const next = previous.then(task, task)
	const settled = next.catch(() => undefined)
	folderQueues.set(directory, settled)
	void settled.then(() => {
		if (folderQueues.get(directory) === settled) folderQueues.delete(directory)
	})
	return next
}

/** Writes the file under the next free number; a name something else just took is skipped. */
async function writeNextFile(directory: string, slug: string, jpeg: Uint8Array): Promise<string> {
	await mkdir(directory, { recursive: true })
	let sequence = await nextSequence(directory)
	for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++, sequence++) {
		const name = `${String(sequence).padStart(3, '0')}-${slug}.jpg`
		try {
			await writeFile(join(directory, name), jpeg, { flag: 'wx' })
			return name
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
		}
	}
	throw new Error(`Could not find a free screenshot name in ${directory}`)
}

export function createScreenshotStore(options: ScreenshotStoreOptions): ScreenshotStore {
	const storagePath = options.storagePath ?? getArtifactStoragePath
	return {
		save: async ({ taskId, sessionId, jpeg, pageUrl }) => {
			const folder = `${SCREENSHOT_FOLDER}/${sessionShort(sessionId)}`
			const root = storagePath(taskId)
			const directory = join(root, folder)
			const name = await inFolderQueue(directory, () => writeNextFile(directory, pageSlug(pageUrl), jpeg))
			const fileName = `${folder}/${name}`
			const slug = options.taskSlug()
			const artifactPath = slug ? `.devflow/tasks/${slug}/${fileName}` : join(root, fileName)
			let uploaded = false
			if (options.uploader) {
				const bytes = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength) as ArrayBuffer
				try {
					await options.uploader.uploadS3Artifact({
						fileName,
						contentType: 'image/jpeg',
						contentHash: await computeSha256Hash(bytes),
						fileSizeBytes: bytes.byteLength,
						bytes,
					})
					uploaded = true
				} catch (error) {
					logger.warn({ error, taskId, sessionId, fileName }, 'Could not upload a browser screenshot')
				}
			}
			return { fileName, artifactPath, uploaded }
		},
	}
}
