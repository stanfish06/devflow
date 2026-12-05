import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

import { expect, test, vi } from 'vitest'

import { type Reconcile, startWorkerRuntime } from '../src/devflow/worker-supervisor-runtime'

test('workerd reopens a task alarm and enforces its saved recovery cooldown after restart', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'devflow-worker-runtime-'))
	const id = randomUUID()
	const first = vi.fn<Reconcile>().mockResolvedValueOnce('recovered').mockResolvedValue('watching')
	const second = vi.fn<Reconcile>().mockResolvedValue('inactive')
	let runtime: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined
	try {
		runtime = await startWorkerRuntime(directory, first, 100)
		await Promise.all([runtime.enroll(id), runtime.enroll(id)])
		await vi.waitFor(() => expect(first).toHaveBeenCalledWith(id, 'cooldown'))
		expect(first.mock.calls.filter(([, policy]) => policy === 'recover')).toHaveLength(1)
		await runtime.stop()
		runtime = await startWorkerRuntime(directory, second, 100)
		await runtime.enroll(id)
		await vi.waitFor(() => expect(second).toHaveBeenCalledWith(id, 'cooldown'))
		await delay(250)
		expect(second).toHaveBeenCalledTimes(1)
		await runtime.enroll(id)
		await vi.waitFor(() => expect(second).toHaveBeenCalledWith(id, 'recover'))
	} finally {
		await runtime?.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)

test('workerd journals complete Bash results and restores their order after the task becomes inactive and workerd restarts', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'devflow-worker-journal-'))
	const task = randomUUID()
	const sessionId = randomUUID()
	const toolCallId = randomUUID()
	const command = 'pwd; echo diagnostic >&2; exit 7'
	const bash = spawnSync('bash', ['-c', command], { cwd: directory, encoding: 'utf8' })
	expect(bash.status).toBe(7)
	expect(bash.stdout).toBe(directory + '\n')
	expect(bash.stderr).toBe('diagnostic\n')
	const call = {
		eventId: randomUUID(),
		sessionId,
		eventType: 'tool_call',
		role: 'assistant',
		toolName: 'Bash',
		toolCallId,
		toolInputJson: { command, timeout: 3000 },
	}
	const result = {
		eventId: randomUUID(),
		sessionId,
		eventType: 'tool_result',
		role: 'user',
		toolResultForId: toolCallId,
		toolResultContent: JSON.stringify({ stdout: bash.stdout, stderr: bash.stderr, exitCode: bash.status }),
	}
	const large = { ...result, eventId: randomUUID(), toolResultContent: '😀'.repeat(2_500_000) + '\u0000end' }
	const reconcile = vi.fn<Reconcile>().mockResolvedValue('inactive')
	let runtime: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined
	try {
		runtime = await startWorkerRuntime(directory, reconcile, 100)
		const requests = vi.spyOn(globalThis, 'fetch')
		let journalUrl: string
		try {
			expect(await runtime.appendJournal(task, call)).toBe(1)
			journalUrl = String(requests.mock.calls[0]?.[0])
		} finally {
			requests.mockRestore()
		}
		expect((await fetch(journalUrl)).status).toBe(403)
		expect((await fetch(journalUrl, { method: 'PUT', body: JSON.stringify(call) })).status).toBe(403)
		expect(await Promise.all([runtime.appendJournal(task, result), runtime.appendJournal(task, result)])).toEqual([
			2, 2,
		])
		expect(await runtime.appendJournal(task, { ...call, toolInputJson: { timeout: 3000, command } })).toBe(1)
		await expect(
			runtime.appendJournal(task, { ...result, toolResultContent: 'conflicting output' }),
		).rejects.toThrow('409')
		expect(
			await runtime.appendJournal(
				task,
				{ ...result, toolResultContent: 'weaker historical projection' },
				{ onlyIfMissing: true },
			),
		).toBe(2)
		expect(await runtime.missingJournalEvents(task, [call.eventId, large.eventId, result.eventId])).toEqual([
			large.eventId,
		])
		expect(await runtime.appendJournal(task, large)).toBe(3)
		await runtime.enroll(task)
		await vi.waitFor(() => expect(reconcile).toHaveBeenCalledWith(task, 'recover'))
		await delay(200)
		await runtime.stop()
		const state = join(directory, 'state', 'devflow-supervised-task-v1')
		const files = (await readdir(state)).filter(
			(filename) => filename.endsWith('.sqlite') && filename !== 'metadata.sqlite',
		)
		expect(files).toHaveLength(1)
		const sqlite = new DatabaseSync(join(state, files[0]!), { readOnly: true })
		try {
			expect(sqlite.prepare('SELECT task_id FROM worker_identity').get()?.task_id).toBe(task)
			const stored = sqlite.prepare('SELECT event_id, payload FROM worker_journal WHERE seq = 2').get()
			expect(stored?.event_id).toBe(result.eventId)
			expect(JSON.parse(String(stored?.payload))).toEqual(result)
			const overflow = sqlite
				.prepare('SELECT payload FROM worker_transcript WHERE event_id = ?')
				.get(large.eventId)
			expect(JSON.parse(String(overflow?.payload)).toolResultContent).toBe(large.toolResultContent)
		} finally {
			sqlite.close()
		}
		runtime = await startWorkerRuntime(directory, reconcile, 100)
		expect(await runtime.readJournal(task, 0, 2)).toEqual([
			{ seq: 1, event: call },
			{ seq: 2, event: result },
		])
		expect(await runtime.readJournal(task, 2)).toEqual([{ seq: 3, event: large }])
		expect(await runtime.readJournal(task, 3)).toEqual([])
		expect(await runtime.readJournal(randomUUID())).toEqual([])
		await delay(200)
		expect(reconcile).toHaveBeenCalledTimes(1)
	} finally {
		await runtime?.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)

test('an active alarm reads bounded SQLite recovery context including the latest result and its earlier call', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'devflow-worker-alarm-journal-'))
	const task = randomUUID()
	const sessionId = randomUUID()
	const toolCallId = randomUUID()
	const command = 'git status --short'
	const insert = { sessionId, eventType: 'message', role: 'assistant' }
	let runtime: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined
	let tail: Awaited<ReturnType<NonNullable<typeof runtime>['readJournalTail']>> | undefined
	const reconcile: Reconcile = async (id) => {
		tail = await runtime!.readJournalTail(id, 3200)
		return 'inactive'
	}
	try {
		runtime = await startWorkerRuntime(directory, reconcile, 1000)
		await runtime.appendJournal(task, {
			...insert,
			eventId: randomUUID(),
			eventType: 'tool_call',
			toolCallId,
			toolName: 'Bash',
			toolInputJson: { command },
		})
		for (let i = 0; i < 10; i++) {
			await runtime.appendJournal(task, { ...insert, eventId: randomUUID(), content: 'x'.repeat(4000) })
		}
		const output = 'head' + 'x'.repeat(2_000_000) + 'tail'
		await runtime.appendJournal(task, {
			...insert,
			eventId: randomUUID(),
			eventType: 'tool_result',
			role: 'user',
			toolResultForId: toolCallId,
			toolResultContent: output,
		})
		await runtime.appendJournal(task, { ...insert, eventId: randomUUID(), content: 'latest' })
		await runtime.enroll(task)
		await vi.waitFor(() => expect(tail).toBeDefined(), { timeout: 4000 })
		expect(JSON.stringify(tail).length).toBeLessThanOrEqual(3200)
		expect(tail?.find((row) => row.seq === 1)?.event.toolInputJson).toEqual({ command })
		expect(tail?.find((row) => row.seq === 12)?.event.toolResultContent).toMatch(/^head.*omitted.*tail$/s)
		expect(tail?.at(-1)?.event.content).toBe('latest')
		expect(tail?.map((row) => row.seq)).toEqual(tail?.map((row) => row.seq).sort((a, b) => a - b))
		expect((await runtime.readJournal(task, 11, 1))[0]?.event.toolResultContent).toBe(output)
	} finally {
		await runtime?.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)
