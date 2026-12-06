import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, test } from '@playwright/test'

import { withProjectWorker } from './project-worker-harness'

type Content = { type: string; text?: string; content?: string | Content[]; is_error?: boolean }
type MessagesRequest = {
	model: string
	messages: { role: string; content: string | Content[] }[]
	tools?: { name: string }[]
}

test('an ordinary Claude project task spawns a separate durable worker card', async ({ page }, testInfo) => {
	const prompt = 'Spawn a worker to review the local fixture'
	const childPrompt = 'Review the local fixture documentation'
	const spawn = 'mcp__devflow__spawn_worker'
	const errors: string[] = []
	let workerId: string | undefined
	let childReceivedAssignment = false
	const server = createServer(async (req, res) => {
		if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
			res.writeHead(404).end()
			return
		}
		try {
			const chunks: Buffer[] = []
			for await (const chunk of req) chunks.push(Buffer.from(chunk))
			const body = JSON.parse(Buffer.concat(chunks).toString()) as MessagesRequest
			const user = body.messages.filter((m) => m.role === 'user')
			const message = user.at(-1)?.content ?? ''
			const parts = typeof message === 'string' ? [{ type: 'text', text: message }] : message
			const result = parts.find((part) => part.type === 'tool_result')
			const text = parts.map((part) => part.text ?? '').join('\n')
			const id = randomUUID()
			let block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }
			if (result) {
				if (result.is_error) throw new Error('spawn_worker returned a tool error')
				const value = typeof result.content === 'string' ? result.content : result.content?.[0]?.text
				const receipt = JSON.parse(value ?? '{}') as { workerId?: string }
				if (!receipt.workerId) throw new Error('spawn_worker returned no workerId')
				workerId = receipt.workerId
				block = { type: 'text', text: 'Created worker ' + workerId }
			} else if (text.includes(prompt)) {
				if (!body.tools?.some((t) => t.name === spawn))
					throw new Error('The task model did not receive ' + spawn)
				block = {
					type: 'tool_use',
					id: 'toolu_' + id,
					name: spawn,
					input: { key: 'fixture-review', prompt: childPrompt },
				}
			} else {
				if (text.includes(childPrompt)) childReceivedAssignment = true
				block = { type: 'text', text: 'Fixture review complete.' }
			}
			const toolCall = block.type === 'tool_use'
			const events = [
				{
					type: 'message_start',
					message: {
						id: 'msg_' + id,
						type: 'message',
						role: 'assistant',
						model: body.model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 8, output_tokens: 0 },
					},
				},
				{
					type: 'content_block_start',
					index: 0,
					content_block: toolCall ? { ...block, input: {} } : { type: 'text', text: '' },
				},
				{
					type: 'content_block_delta',
					index: 0,
					delta:
						block.type === 'tool_use'
							? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
							: { type: 'text_delta', text: block.text },
				},
				{ type: 'content_block_stop', index: 0 },
				{
					type: 'message_delta',
					delta: { stop_reason: toolCall ? 'tool_use' : 'end_turn', stop_sequence: null },
					usage: { output_tokens: 8 },
				},
				{ type: 'message_stop' },
			]
			res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
				events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
			)
		} catch (error) {
			errors.push(String(error))
			res.writeHead(400).end(String(error))
		}
	})
	try {
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject)
			server.listen(0, '127.0.0.1', resolve)
		})
		await withProjectWorker(
			page,
			'claude-task',
			async ({ client, taskId, projectId, card, progress }) => {
				progress('waiting for Claude to receive its child worker ID')
				await expect
					.poll(() => errors[0] ?? (workerId && childReceivedAssignment ? 'spawned' : 'waiting'), {
						timeout: 60_000,
					})
					.toBe('spawned')
				expect(workerId).not.toBe(taskId)
				const receipts = await client.query(
					"SELECT c.worker_id FROM worker_orchestration_commands c JOIN tasks t ON t.id=c.worker_id WHERE c.parent_task_id=$1 AND c.operation='spawn' AND t.project_id=$2",
					[taskId, projectId],
				)
				expect(receipts.rows).toEqual([{ worker_id: workerId }])
				await expect(card).toBeVisible()
				const child = page.locator(`[data-task-id="${workerId}"]`)
				await expect(child).toBeVisible()
				await expect(child.locator('[data-worker-state]')).toHaveAttribute('data-worker-state', 'running')
				await expect(child.locator('[data-worker-agent]')).toHaveAttribute(
					'data-worker-agent',
					'ready_for_input',
				)
				await testInfo.attach('parent-and-worker', { body: await page.screenshot(), contentType: 'image/png' })
			},
			{ prompt, anthropicPort: (server.address() as AddressInfo).port },
		)
	} finally {
		server.closeAllConnections()
		server.close()
	}
})
