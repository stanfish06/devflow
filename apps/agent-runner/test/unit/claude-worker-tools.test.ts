import { expect, test, vi } from 'vitest'

import { createClaudeWorkerTools } from '@/agents/claudecode/mcp/worker-tools'
import { canOrchestrateWorkers } from '@/agents/shared/devflow-tools/worker-tools'

test('only project task sessions and the designated session on a durable worker can orchestrate', () => {
	const project = { project_id: crypto.randomUUID(), worker_state: null, worker_session_id: null }
	const owner = { id: crypto.randomUUID(), worker_run_id: crypto.randomUUID() }
	const fork = { id: crypto.randomUUID(), worker_run_id: null }
	const worker = { ...project, worker_state: 'running' as const, worker_session_id: owner.id }
	expect(canOrchestrateWorkers(project, fork)).toBe(true)
	expect(canOrchestrateWorkers(worker, owner)).toBe(true)
	expect(canOrchestrateWorkers(worker, fork)).toBe(false)
	expect(canOrchestrateWorkers({ ...project, project_id: null }, fork)).toBe(false)
	expect(canOrchestrateWorkers({ ...project, project_id: null }, owner)).toBe(true)
	expect(canOrchestrateWorkers(worker, { ...fork, worker_run_id: owner.worker_run_id })).toBe(false)
	expect(canOrchestrateWorkers(undefined, owner)).toBe(false)
})

test('Claude offers project worker tools and passes only validated model arguments to the bound dispatcher', async () => {
	const workerId = crypto.randomUUID()
	const dispatch = vi.fn().mockResolvedValue({ workerId })
	const tools = createClaudeWorkerTools(dispatch)
	expect(tools.map(({ name }) => name)).toEqual([
		'spawn_worker',
		'prompt_worker',
		'list_workers',
		'run_worker_script',
		'inspect_worker',
		'resume_worker_script',
	])
	const spawn = tools.find(({ name }) => name === 'spawn_worker')!
	const result = await spawn.handler({ key: 'review-docs', prompt: 'Review the documentation.' }, {})
	expect(dispatch).toHaveBeenCalledWith({ kind: 'spawn', key: 'review-docs', prompt: 'Review the documentation.' })
	expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ workerId }) }], isError: false })
	dispatch.mockRejectedValueOnce(new Error('Worker unavailable'))
	const inspect = tools.find(({ name }) => name === 'inspect_worker')!
	expect(await inspect.handler({ workerId, jobId: undefined, after: undefined }, {})).toMatchObject({
		isError: true,
		content: [{ type: 'text', text: 'Worker unavailable' }],
	})
})
