import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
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
		await expect(startWorkerRuntime(directory, second, 100)).rejects.toThrow('Worker supervisor process exited')
		await Promise.all([runtime.enroll(id), runtime.enroll(id)])
		await vi.waitFor(() => expect(first).toHaveBeenCalledWith(id, 'cooldown'))
		expect(first.mock.calls.filter(([, policy]) => policy === 'recover')).toHaveLength(1)
		await runtime.stop()
		runtime = await startWorkerRuntime(directory, second, 100)
		await vi.waitFor(() => expect(second).toHaveBeenCalledWith(id, 'cooldown'))
		await delay(250)
		expect(second).toHaveBeenCalledTimes(1)
		await runtime.enroll(id)
		await vi.waitFor(() => expect(second).toHaveBeenCalledWith(id, 'recover', expect.any(String)))
	} finally {
		await runtime?.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)

test.each(['api', 'watcher'] as const)(
	'the workerd process owns its directory through loss of its %s',
	async (crash) => {
		const directory = await mkdtemp(join(tmpdir(), 'devflow-owner-'))
		const id = randomUUID()
		const runtimeModule = new URL('../src/devflow/worker-supervisor-runtime.ts', import.meta.url).href
		const fixture = spawn(
			'bun',
			[
				'-e',
				`
		import { startWorkerRuntime } from ${JSON.stringify(runtimeModule)}
		const [directory, id] = process.argv.slice(-2)
		const runtime = await startWorkerRuntime(directory, async () => 'inactive')
		await runtime.appendJournal(id, {sessionId:id, eventId:id, eventType:'message', role:'user', content:'saved'})
		console.log('ready')
		process.stdin.resume().on('end', async () => { await runtime.stop(); process.exit(0) })
	`,
				directory,
				id,
			],
			{ stdio: ['pipe', 'pipe', 'inherit'] },
		)
		const exit = once(fixture, 'exit')
		let restarted: Awaited<ReturnType<typeof startWorkerRuntime>> | undefined
		try {
			await Promise.race([
				once(fixture.stdout, 'data'),
				exit.then(() => {
					throw new Error('Fixture exited before readiness')
				}),
			])
			if (crash === 'watcher') {
				// Select only the watch process under this fixture's actual workerd child.
				const result = spawnSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
				expect(result.status).toBe(0)
				const rows = result.stdout
					.trim()
					.split('\n')
					.map((line) => line.trim().split(/\s+/))
				const runtimes = rows.filter(
					([, ppid, command]) => Number(ppid) === fixture.pid && command?.endsWith('workerd'),
				)
				expect(runtimes).toHaveLength(1)
				const watchers = rows.filter(
					([, ppid, command]) => ppid === runtimes[0]?.[0] && /python/i.test(command ?? ''),
				)
				expect(watchers).toHaveLength(1)
				process.kill(Number(watchers[0]![0]), 'SIGKILL')
				await expect(startWorkerRuntime(directory, async () => 'inactive')).rejects.toThrow(
					'Worker supervisor process exited',
				)
				fixture.stdin.end()
			} else {
				fixture.kill('SIGKILL')
			}
			await exit
			await vi.waitFor(
				async () => {
					restarted = await startWorkerRuntime(directory, async () => 'inactive')
				},
				{ timeout: 8000, interval: 200 },
			)
			expect((await restarted!.readJournal(id)).map(({ event }) => event.content)).toEqual(['saved'])
		} finally {
			fixture.stdin.end()
			await restarted?.stop()
			await exit
			await rm(directory, { recursive: true, force: true })
		}
	},
	20_000,
)

test('a newer enrollment survives an in-flight inactive reply', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'devflow-worker-reenroll-'))
	const id = randomUUID()
	const first = Promise.withResolvers<'inactive'>()
	const reconcile = vi
		.fn<Reconcile>()
		.mockImplementationOnce(() => first.promise)
		.mockResolvedValue('inactive')
	const runtime = await startWorkerRuntime(dir, reconcile, 100)
	try {
		await runtime.enroll(id)
		await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1))
		await runtime.enroll(id)
		first.resolve('inactive')
		await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2))
		await delay(250)
		expect(reconcile).toHaveBeenCalledTimes(2)
	} finally {
		first.resolve('inactive')
		await runtime.stop()
		await rm(dir, { recursive: true, force: true })
	}
})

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
		await vi.waitFor(() => expect(reconcile).toHaveBeenCalledWith(task, 'recover', expect.any(String)))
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
			await runtime.appendJournal(task, {
				...insert,
				eventId: randomUUID(),
				role: i === 0 ? 'user' : 'assistant',
				content: i === 0 ? 'Use the updated target.' : 'x'.repeat(4000),
			})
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
		expect(tail?.find((row) => row.seq === 2)?.event.content).toBe('Use the updated target.')
		expect(tail?.find((row) => row.seq === 12)?.event.toolResultContent).toMatch(/^head.*omitted.*tail$/s)
		expect(tail?.at(-1)?.event.content).toBe('latest')
		expect(tail?.map((row) => row.seq)).toEqual(tail?.map((row) => row.seq).sort((a, b) => a - b))
		expect((await runtime.readJournal(task, 11, 1))[0]?.event.toolResultContent).toBe(output)
	} finally {
		await runtime?.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)

test('script checkpoints fence expired executors, preserve committed output and resume under the same ID after restart', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'devflow-script-jobs-'))
	const taskId = randomUUID()
	const jobId = 'scan-branches'
	const submission = { jobId, source: 'export default async ({input}) => input', input: { target: 'project' } }
	const reconcile = vi.fn<Reconcile>().mockResolvedValue('inactive')
	const dispatch = vi.fn(async (_id: string) => {})
	let runtime = await startWorkerRuntime(directory, reconcile, 40, dispatch, 600)
	try {
		const saved = await runtime.submitScript(taskId, submission)
		expect(saved).toMatchObject({ jobId, status: 'queued', onInterrupt: 'pause', version: 0, state: null })
		await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(taskId))
		const claim = await runtime.claimScript(taskId)
		expect(claim).toMatchObject({ jobId, version: 0, input: submission.input, source: submission.source })
		const lease = claim!.lease
		await runtime.submitScript(taskId, submission)
		await expect(runtime.submitScript(taskId, { ...submission, source: 'changed source' })).rejects.toThrow('409')
		expect(await runtime.claimScript(taskId)).toBeNull()
		await runtime.checkpointScript(taskId, jobId, lease, 1, { cursor: 3 }, { stdout: 'created' })
		await runtime.checkpointScript(taskId, jobId, lease, 1, { cursor: 3 }, { stdout: 'created' })
		await expect(
			runtime.checkpointScript(taskId, jobId, lease, 1, { cursor: 4 }, { stdout: 'created' }),
		).rejects.toThrow('409')
		await expect(runtime.checkpointScript(taskId, jobId, lease, 3, { cursor: 9 }, null)).rejects.toThrow('409')
		await runtime.stop()
		await delay(650)
		runtime = await startWorkerRuntime(directory, reconcile, 40, dispatch, 600)
		expect(await runtime.readScript(taskId, jobId)).toMatchObject({
			status: 'paused',
			version: 1,
			state: { cursor: 3 },
			attempts: 1,
		})
		expect(await runtime.claimScript(taskId)).toBeNull()
		expect(await runtime.scriptCheckpoints(taskId, jobId)).toEqual([
			{ version: 1, state: { cursor: 3 }, output: { stdout: 'created' } },
		])
		await runtime.resumeScript(taskId, jobId)
		const next = await runtime.claimScript(taskId)
		expect(next?.lease).not.toBe(lease)
		expect(next).toMatchObject({ version: 1, state: { cursor: 3 } })
		await expect(runtime.checkpointScript(taskId, jobId, lease, 2, { cursor: 5 }, null)).rejects.toThrow('409')
		await expect(runtime.finishScript(taskId, jobId, lease, { result: 'stale result' })).rejects.toThrow('409')
		await runtime.renewScript(taskId, jobId, next!.lease)
		await runtime.checkpointScript(taskId, jobId, next!.lease, 2, { cursor: 5 }, 'follow-up')
		await runtime.finishScript(taskId, jobId, next!.lease, { result: { total: 5 } })
		await runtime.finishScript(taskId, jobId, next!.lease, { result: { total: 5 } })
		expect(await runtime.scriptCheckpoints(taskId, jobId, 1, 1)).toEqual([
			{ version: 2, state: { cursor: 5 }, output: 'follow-up' },
		])
		expect(await runtime.listScripts(taskId)).toEqual([
			expect.objectContaining({ status: 'completed', version: 2, result: { total: 5 }, attempts: 2 }),
		])
		expect(await runtime.readScript(randomUUID(), jobId)).toBeNull()
		expect(reconcile).not.toHaveBeenCalled()
	} finally {
		await runtime.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)

test('queued scripts redispatch after a workerd restart while the primary agent is idle', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'devflow-script-schedule-'))
	const taskId = randomUUID()
	const first = vi.fn(async (_task: string) => {})
	const reopened = vi.fn(async (_task: string) => {})
	const agent = vi.fn<Reconcile>().mockResolvedValue('inactive')
	let runtime = await startWorkerRuntime(directory, agent, 70, first, 700)
	try {
		await runtime.enroll(taskId)
		await vi.waitFor(() => expect(agent).toHaveBeenCalled())
		await runtime.submitScript(taskId, { jobId: 'a', source: '(x) => x', input: 0 })
		await vi.waitFor(() => expect(first).toHaveBeenCalled())
		await runtime.stop()
		runtime = await startWorkerRuntime(directory, agent, 70, reopened, 700)
		await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith(taskId), { timeout: 3000 })
		const a = await runtime.claimScript(taskId)
		await runtime.submitScript(taskId, { jobId: 'b', source: '(x) => x', input: 1 })
		await runtime.setScriptMode(taskId, 'paused')
		await expect(runtime.renewScript(taskId, 'a', a!.lease)).rejects.toThrow('409')
		expect(await runtime.claimScript(taskId)).toBeNull()
		await runtime.setScriptMode(taskId, 'running')
		expect(await runtime.claimScript(taskId)).toMatchObject({ jobId: 'a', version: 0 })
		await runtime.setScriptMode(taskId, 'killed')
		await expect(runtime.setScriptMode(taskId, 'running')).rejects.toThrow('409')
		expect((await runtime.listScripts(taskId, 'a', 1))[0]).toMatchObject({ jobId: 'b', status: 'killed' })
	} finally {
		await runtime.stop()
		await rm(directory, { recursive: true, force: true })
	}
}, 15_000)
