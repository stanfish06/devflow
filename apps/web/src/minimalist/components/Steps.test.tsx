import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ToolStep } from '@/minimalist/lib/transcript'

import { StepList } from './Steps'

vi.mock('@/components/TaskArtifactInline', () => ({
	TaskArtifactInline: ({ path, alt }: { path: string; alt?: string }) => (
		<img data-testid="artifact-image" data-path={path} alt={alt} />
	),
}))

const PATH = '.devflow/tasks/signup-form/browser/a1b2c3/004-signup.jpg'

function browserStep(tool: string, result: string | null, isError = false): ToolStep {
	return {
		kind: 'tool',
		id: `${tool}-1`,
		toolCallId: `${tool}-1`,
		name: `mcp__browser__${tool}`,
		input: {},
		result,
		isError,
		approvalStatus: null,
		approvalId: null,
		startedAt: 0,
		endedAt: 1_000,
		children: [],
	}
}

describe('browser screenshot steps', () => {
	it('show the screenshot artifact under the step', () => {
		render(
			<StepList
				steps={[
					browserStep(
						'screenshot',
						`Screenshot of http://localhost:5173/signup (1280×800)\n![screenshot](${PATH})`,
					),
				]}
			/>,
		)
		expect(screen.getByRole('button', { name: /Took a screenshot of localhost:5173\/signup/ })).toBeInTheDocument()
		expect(screen.getByTestId('artifact-image')).toHaveAttribute('data-path', PATH)
	})

	it('show nothing when the screenshot was not kept or the call failed', () => {
		render(
			<StepList
				steps={[
					browserStep('screenshot', 'Screenshot of about:blank (1280×800)'),
					browserStep('snapshot', `URL: http://localhost:5173/\n![screenshot](${PATH})`),
					browserStep('screenshot', 'The task browser is not running. Call browser_start.', true),
				]}
			/>,
		)
		expect(screen.queryByTestId('artifact-image')).toBeNull()
	})
})
