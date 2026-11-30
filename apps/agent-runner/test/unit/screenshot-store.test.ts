import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, type Mock, test, vi } from 'vitest'

import { createScreenshotStore, pageSlug, sessionShort } from '@/browser/screenshot-store'
import type { ISyncManager } from '@/lib/sync-service-types'

const TASK_ID = '0196a7b2-5c1e-7000-8000-00000000a1b2'
const SESSION_ID = '0196a7b2-5c1e-7000-8000-0000004c2a1f'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02])

let root: string

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'screenshot-store-'))
})

afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})

type Upload = ISyncManager['uploadS3Artifact']

function store(options: { slug?: string | null; upload?: Mock<Upload> | null } = {}) {
	const upload =
		options.upload === undefined ? vi.fn<Upload>(async () => ({ artifactId: 'artifact-1' })) : options.upload
	return {
		upload,
		store: createScreenshotStore({
			uploader: upload ? { uploadS3Artifact: upload } : null,
			taskSlug: () => (options.slug === undefined ? 'signup-form' : options.slug),
			storagePath: (taskId) => join(root, taskId),
		}),
	}
}

describe('screenshot names', () => {
	test('the session folder is the last 6 hex digits of its id', () => {
		expect(sessionShort(SESSION_ID)).toBe('4c2a1f')
		expect(sessionShort('0196A7B2-5C1E-7000-8000-0000004C2A1F')).toBe('4c2a1f')
		expect(sessionShort('integration-session')).toBe('ession')
	})

	test.each([
		['http://localhost:5173/signup', 'signup'],
		['http://localhost:5173/account/Sign_Up?next=/x#top', 'account-sign-up'],
		['http://localhost:5173/', 'home'],
		['http://localhost:5173/docs/index.html', 'docs-index'],
		['about:blank', 'blank'],
		['not a url', 'home'],
		[`http://localhost/${'a'.repeat(80)}`, 'a'.repeat(40)],
	])('%s is named %s', (url, slug) => {
		expect(pageSlug(url)).toBe(slug)
	})
})

describe('createScreenshotStore', () => {
	test('writes the next numbered file in the session folder and uploads it under its nested name', async () => {
		const { store: screenshots, upload } = store()
		const saved = await screenshots.save({
			taskId: TASK_ID,
			sessionId: SESSION_ID,
			jpeg: JPEG,
			pageUrl: 'http://localhost:5173/signup',
		})
		expect(saved).toEqual({
			fileName: 'browser/4c2a1f/001-signup.jpg',
			artifactPath: '.devflow/tasks/signup-form/browser/4c2a1f/001-signup.jpg',
			uploaded: true,
		})
		const written = await readFile(join(root, TASK_ID, 'browser', '4c2a1f', '001-signup.jpg'))
		expect(new Uint8Array(written)).toEqual(JPEG)
		expect(upload).toHaveBeenCalledWith({
			fileName: 'browser/4c2a1f/001-signup.jpg',
			contentType: 'image/jpeg',
			contentHash: createHash('sha256').update(JPEG).digest('hex'),
			fileSizeBytes: JPEG.byteLength,
			bytes: expect.any(ArrayBuffer),
		})
	})

	test('numbers continue from the highest file already in the folder', async () => {
		const folder = join(root, TASK_ID, 'browser', '4c2a1f')
		await mkdir(folder, { recursive: true })
		await writeFile(join(folder, '003-pricing.jpg'), JPEG)
		await writeFile(join(folder, 'notes.txt'), 'x')
		const { store: screenshots } = store()
		const first = await screenshots.save({
			taskId: TASK_ID,
			sessionId: SESSION_ID,
			jpeg: JPEG,
			pageUrl: 'http://localhost:5173/',
		})
		expect(first.fileName).toBe('browser/4c2a1f/004-home.jpg')
		// Two at once still get one number each.
		const both = await Promise.all(
			['a', 'b'].map((page) =>
				screenshots.save({
					taskId: TASK_ID,
					sessionId: SESSION_ID,
					jpeg: JPEG,
					pageUrl: `http://localhost:5173/${page}`,
				}),
			),
		)
		const numbers = both.map((saved) => saved.fileName.split('/').at(-1)?.slice(0, 3)).sort()
		expect(numbers).toEqual(['005', '006'])
		expect((await readdir(folder)).filter((name) => name.endsWith('.jpg'))).toHaveLength(4)
	})

	test('each session numbers its own folder', async () => {
		const { store: screenshots } = store()
		const save = (sessionId: string) =>
			screenshots.save({ taskId: TASK_ID, sessionId, jpeg: JPEG, pageUrl: 'http://localhost:5173/signup' })
		await save(SESSION_ID)
		expect((await save('0196a7b2-5c1e-7000-8000-000000aaaaaa')).fileName).toBe('browser/aaaaaa/001-signup.jpg')
	})

	test('without a task slug the path is the artifact storage path', async () => {
		const { store: screenshots } = store({ slug: null })
		const saved = await screenshots.save({
			taskId: TASK_ID,
			sessionId: SESSION_ID,
			jpeg: JPEG,
			pageUrl: 'http://localhost:5173/signup',
		})
		expect(saved.artifactPath).toBe(join(root, TASK_ID, 'browser/4c2a1f/001-signup.jpg'))
	})

	test('a failed upload keeps the file and says it was not uploaded', async () => {
		const upload = vi.fn<Upload>(async () => {
			throw new Error('S3 is down')
		})
		const { store: screenshots } = store({ upload })
		const saved = await screenshots.save({
			taskId: TASK_ID,
			sessionId: SESSION_ID,
			jpeg: JPEG,
			pageUrl: 'http://localhost:5173/signup',
		})
		expect(saved.uploaded).toBe(false)
		expect(await readdir(join(root, TASK_ID, 'browser', '4c2a1f'))).toEqual(['001-signup.jpg'])
	})

	test('without an uploader the file stays on disk only', async () => {
		const { store: screenshots } = store({ upload: null })
		const saved = await screenshots.save({
			taskId: TASK_ID,
			sessionId: SESSION_ID,
			jpeg: JPEG,
			pageUrl: 'http://localhost:5173/signup',
		})
		expect(saved).toMatchObject({ fileName: 'browser/4c2a1f/001-signup.jpg', uploaded: false })
	})
})
