import { tool } from '@anthropic-ai/claude-agent-sdk'

import { callWorkerTool, type DispatchWorkerAction, WORKER_TOOLS } from '@/agents/shared/devflow-tools/worker-tools'

export function createClaudeWorkerTools(dispatch: DispatchWorkerAction) {
	return WORKER_TOOLS.map((spec) =>
		tool(spec.name, spec.description, spec.input.shape, async (args) => {
			const result = await callWorkerTool(spec, args, dispatch)
			return { content: [{ type: 'text' as const, text: result.text }], isError: !result.success }
		}),
	)
}
