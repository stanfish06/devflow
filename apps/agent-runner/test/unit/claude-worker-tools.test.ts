import { expect, test, vi } from 'vitest'

import { createClaudeWorkerTools } from '@/agents/claudecode/mcp/worker-tools'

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
