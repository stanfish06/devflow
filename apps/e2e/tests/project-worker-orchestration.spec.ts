import { execFileSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { expect, test } from '@playwright/test'

import { withProjectWorker } from './project-worker-harness'
import { workerSqliteFile, type FixtureInput, type FixtureModel, type FixtureReply } from './worker-native-fixture'

const count = 100
const source = `export default async function (job) {
  for (let n = (job.checkpoint?.n ?? 0) + 1; n <= job.input.count; n++) {
    await new Promise(resolve => setTimeout(resolve, job.input.delayMs))
    await job.commit({ n, receipt: crypto.randomUUID() }, n)
  }
  return job.checkpoint
}`

type Progress = { n: number; receipt: string }
type Status = {
	jobId: string
	version: number
	status: string
	state: Progress
	result: Progress | null
	attempts: number
}
type ResponseData = {
	workerId: string
	agentStatus?: string
	lastReply?: string
	jobId?: string
	workers?: { workerId: string }[]
	scripts?: { jobs?: Status[]; job?: Status; checkpoints?: { version: number; state: Progress; output: number }[] }
}

function decoded(output: unknown): ResponseData {
	// The native Responses API accepts both bare text and arrays of output text blocks.
	const value: unknown = typeof output === 'string' ? JSON.parse(output) : output
	if (Array.isArray(value)) return decoded(value.map((part) => part.text).join(''))
	if (!value || typeof value !== 'object' || !('workerId' in value))
		throw new Error('Missing DevFlow tool response: ' + JSON.stringify(output))
	return value as ResponseData
}

// The fixture model only receives the agent's actual model request. The crash observer owns the cutoff and SQLite connection.
function taskModel() {
	const prompt = 'Orchestrate a checkpointed counter ' + randomUUID().slice(0, 8)
	const childPrompt = 'Record the assigned counter work'
	const childFollowup = 'Confirm the assigned counter work'
	const trace: { name: string; args: object }[] = []
	const childTurns = new Set<string>()
	let preInspectionContext: string | undefined
	let submitted: ResponseData | undefined
	let observed: Status | undefined
	let resumed: ResponseData | undefined
	let modelError = ''
	function tool(name: string, args: object) {
		trace.push({ name, args })
		return { tool: 'devflow_' + name, args }
	}
	function choose(input: FixtureInput[]): FixtureReply {
		const userIndex = input.findLastIndex((item) => item.role === 'user')
		const content = input[userIndex]?.content
		const user = typeof content === 'string' ? content : (content ?? []).map((part) => part.text).join('\n')
		// On a cold Codex turn DevFlow may prepend the previous conversation to the user's new message.
		const continuation = user.trimEnd().split('\n').at(-1)?.trim() === 'resume'
		if (!continuation && (user.includes(childFollowup) || user.includes(childPrompt))) {
			childTurns.add(user.includes(childFollowup) ? 'followup' : 'initial')
			return { text: 'Child assignment acknowledged.' }
		}
		const latest = input.at(-1)
		const previous = input.slice(userIndex + 1).findLast((item) => item.type === 'function_call')
		const response = latest?.type === 'function_call_output' ? decoded(latest.output) : undefined
		if (!continuation && user.includes(prompt)) {
			if (!response) return tool('spawn_worker', { key: 'counter-helper', prompt: childPrompt })
			if (previous?.name === 'devflow_spawn_worker')
				return tool('inspect_worker', { workerId: response.workerId })
			if (previous?.name === 'devflow_inspect_worker') {
				if (
					response.agentStatus !== 'ready_for_input' ||
					response.lastReply !== 'Child assignment acknowledged.'
				)
					return tool('inspect_worker', { workerId: response.workerId })
				return tool('prompt_worker', { workerId: response.workerId, key: 'confirm', prompt: childFollowup })
			}
			if (previous?.name === 'devflow_prompt_worker')
				return tool('run_worker_script', {
					workerId: response.workerId,
					key: 'count',
					source,
					input: { count, delayMs: 180 },
				})
			if (previous?.name === 'devflow_run_worker_script') {
				submitted = response
				return { text: 'Counter submitted.' }
			}
		} else if (continuation) {
			if (!response) {
				preInspectionContext = JSON.stringify(input)
				return tool('list_workers', {})
			}
			if (previous?.name === 'devflow_list_workers') {
				const child = response.workers?.[0]
				if (!child || response.workers?.length !== 1)
					throw new Error('Expected exactly one child in the parent’s worker list')
				return tool('inspect_worker', { workerId: child.workerId })
			}
			if (previous?.name === 'devflow_inspect_worker' && response.scripts?.jobs) {
				const job = response.scripts.jobs[0]
				if (!job || response.scripts.jobs.length !== 1) throw new Error('Missing submitted job')
				return tool('inspect_worker', { workerId: response.workerId, jobId: job.jobId })
			}
			if (previous?.name === 'devflow_inspect_worker' && response.scripts?.job) {
				observed = response.scripts.job
				if (observed.status !== 'paused' || !observed.state?.receipt || observed.version !== observed.state.n)
					throw new Error('Expected an interrupted checkpoint with an observed receipt')
				return tool('resume_worker_script', { workerId: response.workerId, jobId: observed.jobId })
			}
			if (previous?.name === 'devflow_resume_worker_script') {
				resumed = response
				return { text: 'Resumed the checkpointed counter.' }
			}
		}
		throw new Error('Unexpected fixture turn: ' + JSON.stringify({ user, latest, previous }).slice(-2000))
	}
	const model: FixtureModel = {
		prompt,
		async respond(input) {
			try {
				const reply = choose(input)
				if (reply && 'tool' in reply && reply.tool === 'devflow_inspect_worker') await delay(300)
				return reply
			} catch (error) {
				modelError = String(error)
				throw error
			}
		},
	}
	return {
		model,
		trace,
		childTurns,
		get preInspectionContext() {
			return preInspectionContext
		},
		get submitted() {
			return submitted
		},
		get observed() {
			return observed
		},
		get resumed() {
			return resumed
		},
		get error() {
			return modelError
		},
	}
}

type SavedJob = {
	file: string
	status: string
	version: number
	attempts: number
	result: Progress | null
	checkpoints: { version: number; state: Progress; output: number }[]
}
function savedJob(stateDirectory: string, workerId: string, jobId: string, file?: string): SavedJob | null {
	const selected = workerSqliteFile(stateDirectory, workerId, file)
	if (!selected) return null
	const data = execFileSync(
		'python3',
		[
			'-c',
			`
import json,sqlite3,sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=ro',uri=True) as db:
    path=sys.argv[1]
    if not db.execute("select 1 from sqlite_schema where name='worker_script_jobs'").fetchone(): print('null')
    else:
        job=db.execute('select status,version,attempts,result_json from worker_script_jobs where job_id=?',(sys.argv[2],)).fetchone()
        if not job: print('null'); sys.exit(0)
        rows=[{'version':v,'state':json.loads(s),'output':json.loads(o)} for v,s,o in db.execute('select version,state_json,output_json from worker_script_checkpoints where job_id=? order by version',(sys.argv[2],))]
        print(json.dumps(dict(file=path,status=job[0],version=job[1],attempts=job[2],result=json.loads(job[3]) if job[3] else None,checkpoints=rows)))

`,
			selected,
			jobId,
		],
		{ encoding: 'utf8' },
	)
	return JSON.parse(data)
}

function killFixtureAttempt(jobId: string) {
	// Hold a pidfd across validation and kill. A recycled PID cannot target another process.
	return Number(
		execFileSync(
			'python3',
			[
				'-c',
				`
import os,signal,sys
from pathlib import Path
prefix='devflow-script-'+sys.argv[1]+'-'
found=[]
for process in Path('/proc').glob('[0-9]*'):
    try:
        handle=os.pidfd_open(int(process.name))
        try:
            cwd=(process/'cwd').resolve(strict=True)
            argv=(process/'cmdline').read_bytes().split(bytes([0]))
            if not cwd.name.startswith(prefix) or Path(os.readlink(process/'exe')).name!='workerd' or b'serve' not in argv or b'attempt.capnp' not in argv: continue
            parent=lambda pid: next(line.split()[1] for line in (Path('/proc')/pid/'status').read_text().splitlines() if line.startswith('PPid:'))
            if not cwd.name.startswith(prefix+'p'+parent(parent(process.name))+'-'): continue
            found.append((os.dup(handle),int(process.name)))
        finally: os.close(handle)
    except (OSError,PermissionError): continue
if len(found)!=1: sys.exit('Expected precisely one verified workerd for fixture job; found '+str(len(found)))
signal.pidfd_send_signal(found[0][0],signal.SIGKILL)
print(found[0][1])
`,
				jobId,
			],
			{ encoding: 'utf8' },
		).trim(),
	)
}

test('a task agent inspects and resumes its child’s durable script after a blind interruption', async ({
	page,
}, testInfo) => {
	test.skip(
		process.platform !== 'linux',
		'The crash verifier uses Linux pidfds to target only its own script executor',
	)
	test.setTimeout(180_000)
	const task = taskModel()
	await withProjectWorker(
		page,
		'direct',
		async ({ fixture, taskId, sessionId, client, card, crash, restart, progress }) => {
			progress('waiting for native parent and child agent tools')
			await expect.poll(() => task.error || task.submitted?.jobId, { timeout: 40_000 }).toMatch(/^[0-9a-f-]{36}$/)
			const { workerId, jobId } = task.submitted!
			await expect(card.locator('[data-worker-agent]')).toHaveAttribute('data-worker-agent', 'ready_for_input')
			await expect(card.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'running')
			await expect
				.poll(() => Array.from(task.childTurns).sort(), { timeout: 30_000 })
				.toEqual(['followup', 'initial'])
			const cutoff = randomInt(20, 65)
			progress('waiting for an undisclosed cutoff')
			let snapshot: SavedJob | null = null
			await expect
				.poll(
					() => {
						snapshot = savedJob(fixture.stateDirectory, workerId, jobId!, snapshot?.file)
						return snapshot?.version ?? 0
					},
					{ timeout: 40_000, intervals: [80] },
				)
				.toBeGreaterThanOrEqual(cutoff)
			const file = savedJob(fixture.stateDirectory, workerId, jobId!)!.file
			const executor = killFixtureAttempt(jobId!)
			const agentDaemon = await crash()
			progress('waiting for the interrupted lease to expire')
			await expect
				.poll(() => savedJob(fixture.stateDirectory, workerId, jobId!, file)?.status, {
					timeout: 45_000,
					intervals: [500],
				})
				.toBe('paused')
			const interrupted = savedJob(fixture.stateDirectory, workerId, jobId!, file)!
			expect(interrupted.version).toBeLessThan(count)
			const last = interrupted.checkpoints.at(-1)!
			// The resumed agent must rebuild its own thread before discovering the child's checkpoint.
			renameSync(fixture.profile, join(fixture.run, 'lost-native-profile'))
			mkdirSync(fixture.profile)
			writeFileSync(join(fixture.profile, 'config.toml'), fixture.config)
			restart()
			progress('sending only resume to the restarted native parent')
			await card.getByRole('button', { name: new RegExp('^' + task.model.prompt) }).click()
			const message = page.getByRole('textbox', { name: 'Message the agent' })
			await message.fill('resume')
			await page.getByRole('button', { name: 'Send', exact: true }).click()
			await expect.poll(() => task.error || task.resumed?.jobId, { timeout: 45_000 }).toBe(jobId)
			expect(task.preInspectionContext).toBeTruthy()
			expect(task.preInspectionContext).not.toContain(last.state.receipt)
			expect(task.observed).toMatchObject({ jobId, version: last.version, state: last.state, status: 'paused' })
			expect(task.resumed?.workerId).toBe(workerId)
			progress('verifying the counter in worker SQLite')
			await expect
				.poll(() => savedJob(fixture.stateDirectory, workerId, jobId!, file)?.status, {
					timeout: 45_000,
					intervals: [200],
				})
				.toBe('completed')
			const final = savedJob(fixture.stateDirectory, workerId, jobId!, file)!
			const values = Array.from({ length: count }, (_, i) => i + 1)
			expect(final.checkpoints.map((row) => row.version)).toEqual(values)
			expect(final.checkpoints.map((row) => row.output)).toEqual(values)
			expect(final.checkpoints.slice(0, last.version)).toEqual(interrupted.checkpoints)
			expect(final.result?.n).toBe(count)
			expect(final.attempts).toBe(2)
			const messages = await client.query(
				"select content from conversation_events where session_id=$1 and role='user' and event_type='message' order by created_at",
				[sessionId],
			)
			expect(messages.rows.at(-1)?.content).toBe('resume')
			await testInfo.attach('resumed-counter', {
				body: await page.screenshot({ path: join(fixture.run, 'resumed-counter.png') }),
				contentType: 'image/png',
			})
			writeFileSync(
				join(fixture.run, 'orchestration.json'),
				JSON.stringify(
					{
						taskId,
						sessionId,
						workerId,
						jobId,
						executor,
						agentDaemon,
						cutoff,
						interrupted: last,
						toolObserved: task.observed,
						trace: task.trace,
						attempts: final.attempts,
						file,
						outputs: final.checkpoints.map((row) => row.output),
					},
					null,
					2,
				),
			)
		},
		task.model,
	)
})
