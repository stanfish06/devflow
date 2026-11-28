import type { BrowserCommand } from '@devflow/api-contract/lib/browser'
import { ArrowLeft, ArrowRight, Globe, RotateCw, Square } from 'lucide-react'
import { useRef, useState } from 'react'

import { agentName, type BrowserStatus, browserDriver, useTaskBrowser } from '@/minimalist/lib/browser'

import { BrowserViewport } from './BrowserViewport'

/**
 * The task's browser in the center of the task page: the daemon's Chromium as a live screencast.
 * The agent and the user share it. Here the user starts and stops it, and browses in it while no
 * agent is using it.
 */
export function BrowserPanel({ taskId }: { taskId: string }) {
	const { status, connected, unavailable, send } = useTaskBrowser(taskId)
	const driver = browserDriver(status)
	const [request, setRequest] = useState<{ readonly pending: boolean; readonly undelivered: boolean }>({
		pending: false,
		undelivered: false,
	})
	const command = async (type: 'start' | 'stop') => {
		setRequest({ pending: true, undelivered: false })
		try {
			const delivered = await send({ type })
			setRequest({ pending: false, undelivered: !delivered })
		} catch {
			// The API client already told the user what went wrong.
			setRequest({ pending: false, undelivered: false })
		}
	}
	/** Toolbar actions; the API client tells the user if one fails to go out. */
	const browse = (next: BrowserCommand) => void send(next).catch(() => undefined)
	const state = status?.state
	const live = state === 'running' || state === 'starting'
	// While an agent drives, the daemon ignores the user's navigation, so the toolbar says so.
	const canBrowse = state === 'running' && driver.kind !== 'agent'
	return (
		<section className="browser-pane" aria-label="Task browser">
			<div className="browser-toolbar">
				<button
					type="button"
					className="iconbtn"
					aria-label="Back"
					title="Back"
					disabled={!canBrowse}
					onClick={() => browse({ type: 'back' })}
				>
					<ArrowLeft className="i sm" strokeWidth={1.6} />
				</button>
				<button
					type="button"
					className="iconbtn"
					aria-label="Forward"
					title="Forward"
					disabled={!canBrowse}
					onClick={() => browse({ type: 'forward' })}
				>
					<ArrowRight className="i sm" strokeWidth={1.6} />
				</button>
				<button
					type="button"
					className="iconbtn"
					aria-label="Reload"
					title="Reload"
					disabled={!canBrowse}
					onClick={() => browse({ type: 'reload' })}
				>
					<RotateCw className="i sm" strokeWidth={1.6} />
				</button>
				<UrlBar
					url={state === 'running' ? status?.url || 'about:blank' : ''}
					disabled={!canBrowse}
					onNavigate={(url) => browse({ type: 'navigate', url })}
				/>
				<span className="browser-status" role="status">
					{statusLabel(status, connected, unavailable)}
				</span>
				{live ? (
					<button
						type="button"
						className="iconbtn"
						aria-label="Stop browser"
						title="Stop browser"
						disabled={request.pending}
						onClick={() => void command('stop')}
					>
						<Square className="i sm" strokeWidth={1.6} />
					</button>
				) : null}
			</div>
			{state === 'running' ? (
				<BrowserViewport
					taskId={taskId}
					title={status?.title}
					driver={driver}
					diagnostics={status?.diagnostics}
					send={send}
				/>
			) : (
				<div className="browser-empty">
					<BrowserIdle
						status={status}
						unavailable={unavailable}
						pending={request.pending}
						undelivered={request.undelivered}
						onStart={() => void command('start')}
					/>
				</div>
			)}
		</section>
	)
}

function statusLabel(status: BrowserStatus | null, connected: boolean, unavailable: boolean) {
	if (unavailable) return 'Unavailable'
	if (status === null) return 'Connecting…'
	if (!connected) return 'Reconnecting…'
	if (status.state === 'running') {
		const driver = browserDriver(status)
		if (driver.kind === 'agent') return `${agentName(driver.agent)} is driving`
		if (driver.kind === 'user') return "You're in control"
		return 'Running'
	}
	if (status.state === 'starting') return 'Starting…'
	return 'Off'
}

function BrowserIdle({
	status,
	unavailable,
	pending,
	undelivered,
	onStart,
}: {
	status: BrowserStatus | null
	unavailable: boolean
	pending: boolean
	undelivered: boolean
	onStart: () => void
}) {
	if (unavailable)
		return (
			<div>
				<h3>Browser unavailable</h3>
				<p>This task doesn't exist or isn't shared with you.</p>
			</div>
		)
	if (status === null)
		return (
			<div>
				<span className="spin" aria-hidden="true" />
			</div>
		)
	if (status.state === 'starting')
		return (
			<div>
				<h3>Starting the browser…</h3>
				<p>The first start on this machine downloads Chromium, which takes a minute.</p>
			</div>
		)
	return (
		<div>
			<h3>Browser is off</h3>
			<p>
				The agent can start it with <code>browser_start</code>, or you can start it here.
			</p>
			{status.error ? (
				<p className="browser-error" role="alert">
					{status.error}
				</p>
			) : null}
			{undelivered ? (
				<p className="browser-error" role="alert">
					devflow isn't running on the machine that runs this task. Start it there, then try again.
				</p>
			) : null}
			<button type="button" className="btn primary" disabled={pending} onClick={onStart}>
				Start browser
			</button>
		</div>
	)
}

/**
 * The address bar: the page's URL, editable while the user may browse. Enter opens what was typed
 * (a bare `localhost:5173` gets `http://`); Escape or leaving the field puts the URL back.
 */
function UrlBar({ url, disabled, onNavigate }: { url: string; disabled: boolean; onNavigate: (url: string) => void }) {
	const [draft, setDraft] = useState<string | null>(null)
	const input = useRef<HTMLInputElement>(null)
	return (
		<form
			className="browser-url mono"
			title={url}
			onSubmit={(event) => {
				event.preventDefault()
				const target = (draft ?? url).trim()
				setDraft(null)
				input.current?.blur()
				if (target) onNavigate(target)
			}}
		>
			<Globe className="i sm" strokeWidth={1.6} />
			<input
				ref={input}
				className="t"
				aria-label="Address"
				spellCheck={false}
				autoComplete="off"
				disabled={disabled}
				value={draft ?? url}
				onFocus={(event) => {
					setDraft(url)
					event.currentTarget.select()
				}}
				onChange={(event) => setDraft(event.currentTarget.value)}
				onBlur={() => setDraft(null)}
				onKeyDown={(event) => {
					if (event.key !== 'Escape') return
					setDraft(null)
					event.currentTarget.blur()
				}}
			/>
		</form>
	)
}
