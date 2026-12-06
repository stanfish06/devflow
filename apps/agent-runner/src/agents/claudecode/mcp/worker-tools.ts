import { tool } from '@anthropic-ai/claude-agent-sdk'
import z from 'zod/v4'

import { callWorkerTool, type DispatchWorkerAction, WORKER_TOOLS } from '@/agents/shared/devflow-tools/worker-tools'

export function createClaudeWorkerTools(dispatch: DispatchWorkerAction) {
	return WORKER_TOOLS.map((spec) => {
		// MCP arguments already arrive as JSON. The SDK's schema exporter cannot serialize z.json();
		// callWorkerTool validates the value against the shared recursive schema before dispatch.
		const shape =
			spec.kind === 'run_script'
				? { ...spec.input.shape, input: z.unknown().optional().describe('JSON value available as job.input') }
				: spec.input.shape
		return tool(
			spec.name,
			spec.description,
			shape,
			async (args) => {
				const result = await callWorkerTool(spec, args, dispatch)
				return { content: [{ type: 'text' as const, text: result.text }], isError: !result.success }
			},
			{ alwaysLoad: spec.kind === 'spawn' },
		)
	})
}
