import * as z from 'zod'

import { WORKER_TOOLS, type WorkerTool } from '@/agents/shared/devflow-tools/worker-tools'
import type { CodexDynamicTool } from '@/browser/codex-adapter'

const byName = new Map<string, WorkerTool>(WORKER_TOOLS.map((spec) => [`devflow_${spec.name}`, spec] as const))

export function codexWorkerTool(name: unknown) {
	return typeof name === 'string' ? byName.get(name) : undefined
}

export function codexWorkerToolSpecs(): CodexDynamicTool[] {
	return Array.from(byName, ([name, spec]) => {
		const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(spec.input)
		return { type: 'function', name, description: spec.description, inputSchema }
	})
}
