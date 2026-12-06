import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Effect } from 'effect'
import { describe, expect, test } from 'vitest'

import { createClaudeDiffCommentTools, createMcpServer, type McpToolsApi } from '@/agents/claudecode/mcp/devflow-server'
import { TOOL_DESCRIPTIONS } from '@/agents/shared/devflow-tools/schemas'

import { makeMockDaemonApiLayer } from '../mocks/daemon-api.mock'

function makeApi(): McpToolsApi {
	const unusedPromise = async () => {
		throw new Error('unused MCP API method')
	}
	const layer = makeMockDaemonApiLayer({ getDiffComments: () => Effect.succeed({ comments: [] }) })
	return {
		comments: { get: unusedPromise, update: unusedPromise, reply: unusedPromise },
		agents: { research: unusedPromise },
		runDiffCommentEffect: (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer))),
	}
}

describe('Claude diff comment tools', () => {
	test('registers all three exact tools for a task-bound session', async () => {
		const tools = createClaudeDiffCommentTools(makeApi(), 'task-from-server')
		expect(tools.map((tool) => tool.name)).toEqual([
			'get_diff_comments',
			'reply_to_diff_comment',
			'update_diff_comments',
		])
		expect(tools.find((tool) => tool.name === 'update_diff_comments')?.description).toBe(
			TOOL_DESCRIPTIONS.update_diff_comments,
		)
		const getResult = await tools[0]?.handler({ include_resolved: false, offset: 0, limit: 20 }, {})
		expect(getResult).toEqual({ content: [{ type: 'text', text: 'No diff comments found for this task' }] })
	})

	test('does not create task tools for a taskless session', () => {
		expect(createMcpServer(makeApi(), { taskId: null, enableLibraryResearcher: false })).toBeNull()
	})
})

test('Claude can discover and invoke DevFlow tools on a project task over MCP', async () => {
	const calls: unknown[] = []
	const workerId = crypto.randomUUID()
	const server = createMcpServer(makeApi(), {
		taskId: crypto.randomUUID(),
		enableLibraryResearcher: false,
		dispatchWorker: async (action) => {
			calls.push(action)
			return { workerId }
		},
	})!
	const client = new Client({ name: 'project-task', version: '1' })
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
	try {
		await server.instance.connect(serverTransport)
		await client.connect(clientTransport)
		const { tools } = await client.listTools()
		expect(tools.map((t) => t.name)).toEqual(
			expect.arrayContaining([
				'spawn_worker',
				'prompt_worker',
				'list_workers',
				'run_worker_script',
				'inspect_worker',
				'resume_worker_script',
				'get_diff_comments',
				'get_artifact_comments',
			]),
		)
		const assignment = { key: 'child', prompt: 'Review this change' }
		const response = await client.callTool({ name: 'spawn_worker', arguments: assignment })
		expect(response.content).toEqual([{ type: 'text', text: JSON.stringify({ workerId }) }])
		for (const input of [null, 'text', 0, false, [], { items: [1, { nested: true }] }]) {
			const args = { workerId, key: 'script', source: 'export default job => job.input', input }
			const result = await client.callTool({ name: 'run_worker_script', arguments: args })
			expect(result.isError).toBeFalsy()
			expect(calls.at(-1)).toEqual({ kind: 'run_script', ...args })
		}
		expect(calls[0]).toEqual({ kind: 'spawn', ...assignment })
	} finally {
		await client.close()
		await server.instance.close()
	}
})
