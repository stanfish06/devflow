import { Globe } from 'lucide-react'

import { type BrowserStatus, useTaskBrowser } from '@/minimalist/lib/browser'
import { useTaskNavigation } from '@/minimalist/lib/task-navigation'
import { useUi } from '@/minimalist/lib/ui-state'

/** The task sidebar's Browser row: opens the browser pane and shows whether the browser runs. */
export function BrowserNavButton({ taskId, sessionId }: { taskId: string; sessionId?: string }) {
	const navigation = useTaskNavigation(taskId, sessionId)
	const { closeTaskSidebarOnNarrow } = useUi()
	const { status } = useTaskBrowser(taskId)
	const selected = navigation.search.view === 'browser'
	const { label, mark } = describe(status)
	return (
		<button
			type="button"
			className={`row task-browser-row${selected ? ' sel' : ''}`}
			aria-current={selected ? 'page' : undefined}
			onClick={() => {
				navigation.openBrowser()
				closeTaskSidebarOnNarrow()
			}}
		>
			<Globe className="i" strokeWidth={1.6} />
			<span className="t">Browser</span>
			<span className="sr-only">, {label}</span>
			<span className="meta" aria-hidden="true">
				{label}
			</span>
			{mark === 'spin' ? <span className="spin" aria-hidden="true" /> : <span className={`dot ${mark}`} />}
		</button>
	)
}

function describe(status: BrowserStatus | null): { label: string; mark: 'ok' | 'off' | 'err' | 'spin' } {
	if (status?.hostOnline === false) return { label: 'offline', mark: 'off' }
	switch (status?.state) {
		case 'running':
			return { label: 'running', mark: 'ok' }
		case 'starting':
			return { label: 'starting', mark: 'spin' }
		case 'crashed':
			return { label: 'crashed', mark: 'err' }
		default:
			return status?.error ? { label: 'failed', mark: 'err' } : { label: 'off', mark: 'off' }
	}
}
