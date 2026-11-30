import type { BrowserCommand } from '@devflow/api-contract/lib/browser'
import { ArrowLeft, ArrowRight, Globe, RotateCcw, RotateCw, Square } from 'lucide-react'
import { useRef, useState } from 'react'

import { agentName, type BrowserStatus, browserDriver, useTaskBrowser } from '@/minimalist/lib/browser'

import { BrowserViewport } from './BrowserViewport'

type LifecycleCommand = 'start' | 'restart' | 'stop'

/**
 * The task's browser in the center of the task page: the daemon's Chromium as a live screencast.
 * The agent and the user share it. Here the user starts, restarts and stops it, and browses in it
 * while no agent is using it. While the machine that runs the task is offline, the pane says so
 * rather than show a page it cannot reach.
 */
export function BrowserPanel({ taskId }: { taskId: string }) {
	const { status, connected, unavailable, send } = useTaskBrowser(taskId)
	const driver = browserDriver(status)
	const [request, setRequest] = useState<{ readonly pending: boolean; readonly undelivered: boolean }>({
		pending: false,
		undelivered: false,
	})
	const command = async (type: LifecycleCommand) => {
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
	const offline = status?.hostOnline === false
	// A browser on a machine that went offline is out of reach, whatever it last reported.
	const state = offline ? undefined : status?.state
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
				{state === 'running' ? (
					<button
						type="button"
						className="iconbtn"
						aria-label="Restart browser"
						title="Restart browser: reopen this page on the same profile"
						disabled={request.pending}
						onClick={() => void command('restart')}
					>
						<RotateCcw className="i sm" strokeWidth={1.6} />
					</button>
				) : null}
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
						onCommand={(type) => void command(type)}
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
	if (status.hostOnline === false) return 'Offline'
	if (status.state === 'crashed') return 'Crashed'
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
	onCommand,
}: {
	status: BrowserStatus | null
	unavailable: boolean
	pending: boolean
	undelivered: boolean
	onCommand: (type: LifecycleCommand) => void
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
	if (status.hostOnline === false)
		return (
			<div>
				<h3>The browser's machine is offline</h3>
				<p>
					devflow isn't running on the machine that runs this task, so its browser can't be reached. Start
					devflow there to use the browser.
				</p>
			</div>
		)
	if (status.state === 'starting')
		return (
			<div>
				<h3>Starting the browser…</h3>
				<p>The first start on this machine downloads Chromium, which takes a minute.</p>
			</div>
		)
	const undeliveredNote = undelivered ? (
		<p className="browser-error" role="alert">
			devflow isn't running on the machine that runs this task. Start it there, then try again.
		</p>
	) : null
	if (status.state === 'crashed')
		return (
			<div>
				<h3>The browser crashed</h3>
				<p>Restart it to reopen the last page with the same cookies and logins.</p>
				{status.error ? (
					<p className="browser-error" role="alert">
						{status.error}
					</p>
				) : null}
				{undeliveredNote}
				<button type="button" className="btn primary" disabled={pending} onClick={() => onCommand('restart')}>
					Restart browser
				</button>
			</div>
		)
	return (
		<div>
			<h3>Browser is off</h3>
			<p>
				The agent can start it with <code>browser_start</code>, or you can start it here. It reopens the last
				page it showed.
			</p>
			{status.error ? (
				<p className="browser-error" role="alert">
					{status.error}
				</p>
			) : null}
			{undeliveredNote}
			<button type="button" className="btn primary" disabled={pending} onClick={() => onCommand('start')}>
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
