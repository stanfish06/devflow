import { createInterface } from 'node:readline'

import { executeWorkerScript } from '../../src/devflow/worker-script-executor'
import { startWorkerRuntime, type ScriptSubmission } from '../../src/devflow/worker-supervisor-runtime'

// Run both workerd processes under an isolated process group for hard-crash tests.
const [directory, workerId, jobId] = process.argv.slice(2)
if (!directory || !workerId || !jobId) throw new Error('Missing fixture IDs')
const runtime = await startWorkerRuntime(
	directory,
	async () => 'inactive',
	35,
	async (id) => {
		const claim = await runtime.claimScript(id)
		if (claim) void executeWorkerScript(runtime, id, claim, new AbortController().signal, 150).catch(console.error)
	},
	800,
)
console.log(JSON.stringify({ ready: true }))
for await (const text of createInterface({ input: process.stdin })) {
	const command: { submit?: ScriptSubmission; resume?: boolean } = JSON.parse(text)
	if (command.submit) await runtime.submitScript(workerId, command.submit)
	if (command.resume) await runtime.resumeScript(workerId, jobId)
	console.log(JSON.stringify(await runtime.readScript(workerId, jobId)))
}
await runtime.stop()
