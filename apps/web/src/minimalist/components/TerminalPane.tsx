import type { ServerControl } from '@devflow/schemas/zod/terminal/protocol'
import { RotateCcw, X } from 'lucide-react'
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { VITE_PUBLIC_SYNC_ORIGIN } from '@/collections/config'
import { useMountEffect } from '@/hooks/useMountEffect'
import { useAuth } from '@/integrations/devflow/local-authkit'
import { setTaskTerminalStatus } from '@/minimalist/lib/task-terminal'
import { openTerminalSession, type TerminalSession } from '@/minimalist/terminal/connection'
import { Terminal } from '@/minimalist/terminal/terminal'

type Opened = Omit<Extract<ServerControl, { t: 'opened' | 'attach' }>, 't'>

export type TerminalStatus =
	| { readonly state: 'connecting' }
	/** The shell's sandbox is still coming up (a VM booting); `detail` says what is happening. */
	| { readonly state: 'starting'; readonly detail: string }
	| { readonly state: 'open'; readonly opened: Opened }
	| { readonly state: 'reconnecting'; readonly opened: Opened | null }
	| { readonly state: 'exited'; readonly reason: string }

/**
 * Where the shell runs, for the header: the host, the task's VM, or for a Docker task which
 * container (the agent's running one, or a fresh one while the agent is idle).
 */
export function terminalWhere(opened: Opened): string {
	if (opened.kind === 'docker') return opened.target
	return opened.kind === 'none' ? opened.target : opened.kind
}

/** Said when a Docker task's agent container went away under its shell. */
const AGENT_RUN_ENDED = 'agent run ended'

/** What the header's buttons drive. */
interface TerminalControls {
	restart(): void
	end(): void
	reconnect(): void
}

/**
 * The task's shell, docked under the centre column. It connects the first time the pane opens and
 * stays connected while the task page is mounted, so hiding the pane, opening an artifact or
 * switching sessions doesn't touch the shell. The shell itself lives on the daemon, one per task and
 * user: leaving the page only detaches, and coming back reattaches and replays its recent output.
 *
 * Restart starts a fresh shell; close ends the shell and hides the pane.
 */
export function TerminalPane({
	taskId,
	sessionId,
	active,
	onClose,
}: {
	taskId: string
	sessionId?: string
	active: boolean
	onClose?: () => void
}) {
	const [status, setStatus] = useState<TerminalStatus>({ state: 'connecting' })
	const controls = useRef<TerminalControls | null>(null)
	const opened = status.state === 'open' || status.state === 'reconnecting' ? status.opened : null
	let meta = 'connecting…'
	if (!sessionId) meta = 'start a session to open a terminal'
	else if (status.state === 'exited') meta = status.reason
	else if (status.state === 'starting') meta = status.detail
	else if (opened) meta = opened.cwd
	return (
		<>
			<header className="term-head">
				<span className="t">Terminal</span>
				{opened ? <span className="term-kind">{terminalWhere(opened)}</span> : null}
				<span className="meta" title={meta}>
					{meta}
				</span>
				<span className="sp" />
				{sessionId ? (
					<button
						type="button"
						className="iconbtn"
						aria-label="Restart terminal"
						title="Restart: end this shell and start a new one"
						disabled={status.state !== 'open'}
						onClick={() => controls.current?.restart()}
					>
						<RotateCcw className="i sm" />
					</button>
				) : null}
				<button
					type="button"
					className="iconbtn"
					aria-label="Close terminal"
					title="Close: end this shell and hide the terminal"
					onClick={() => {
						controls.current?.end()
						onClose?.()
					}}
				>
					<X className="i sm" />
				</button>
			</header>
			{sessionId ? (
				<TerminalView
					taskId={taskId}
					sessionId={sessionId}
					active={active}
					status={status}
					onStatus={setStatus}
					controls={controls}
				/>
			) : (
				<div className="term-view term-empty">
					No session yet: the terminal runs where the task's agent runs.
				</div>
			)}
		</>
	)
}

function TerminalView({
	taskId,
	sessionId,
	active,
	status,
	onStatus,
	controls,
}: {
	taskId: string
	sessionId: string
	active: boolean
	status: TerminalStatus
	onStatus: (status: TerminalStatus) => void
	controls: RefObject<TerminalControls | null>
}) {
	const view = useRef<HTMLDivElement>(null)
	const host = useRef<HTMLDivElement>(null)
	const [terminal, setTerminal] = useState<Terminal | null>(null)
	const [started, setStarted] = useState(active)
	if (active && !started) setStarted(true)
	const { getAccessToken } = useAuth()
	// The shell is per task, not per session: a session switch keeps the connection, and the next
	// connection (a reconnect, a restart) asks from the session selected then.
	const latestSession = useRef(sessionId)
	useLayoutEffect(() => {
		latestSession.current = sessionId
	}, [sessionId])
	const session = useRef<TerminalSession | null>(null)

	useMountEffect(() => {
		let disposed = false
		let created: Terminal | null = null
		void Terminal.create().then(
			(instance) => {
				if (disposed) {
					instance.dispose()
					return
				}
				created = instance
				if (host.current) instance.open(host.current)
				// e2e reads the screen through the view, since the canvas holds no text.
				if (view.current)
					Object.defineProperty(view.current, 'terminalText', {
						value: () => instance.text(),
						configurable: true,
					})
				setTerminal(instance)
			},
			(error: unknown) =>
				onStatus({ state: 'exited', reason: error instanceof Error ? error.message : String(error) }),
		)
		return () => {
			disposed = true
			created?.dispose()
		}
	})

	useEffect(() => {
		if (!terminal || !started) return
		let opened: Opened | null = null
		onStatus({ state: 'connecting' })
		const live = openTerminalSession({
			target: () => ({
				syncOrigin: VITE_PUBLIC_SYNC_ORIGIN,
				taskId,
				sessionId: latestSession.current,
				cols: terminal.cols,
				rows: terminal.rows,
			}),
			token: getAccessToken,
			handlers: {
				onBytes: (bytes) => terminal.write(bytes),
				// Until `opened`: a VM can take minutes to boot, so say what is happening meanwhile.
				onStarting: (detail) => onStatus({ state: 'starting', detail }),
				onOpen: ({ t: _t, ...control }) => {
					// A new shell, or a running one whose recent output is about to be replayed.
					terminal.reset()
					opened = control
					onStatus({ state: 'open', opened: control })
					setTaskTerminalStatus(taskId, 'running')
				},
				onReconnecting: () => onStatus({ state: 'reconnecting', opened }),
				onExited: (reason) => {
					onStatus({ state: 'exited', reason })
					setTaskTerminalStatus(taskId, 'exited')
				},
			},
		})
		session.current = live
		controls.current = {
			restart: () => live.restart(),
			end: () => live.end(),
			reconnect: () => {
				onStatus({ state: 'connecting' })
				live.reconnect()
			},
		}
		const cleanups = [
			terminal.onData((bytes) => live.send(bytes)),
			terminal.onResize(({ cols, rows }) => live.resize(cols, rows)),
		]
		return () => {
			for (const cleanup of cleanups) cleanup()
			// Leaving only detaches: the shell keeps running on the daemon for the next visit.
			live.dispose()
			if (session.current === live) session.current = null
			controls.current = null
			setTaskTerminalStatus(taskId, null)
		}
	}, [terminal, started, taskId, getAccessToken, onStatus, controls])

	// Reopening the pane after its shell ended starts a new one.
	const wasActive = useRef(active)
	useEffect(() => {
		const reopened = active && !wasActive.current
		wasActive.current = active
		if (reopened && status.state === 'exited') controls.current?.reconnect()
	}, [active, status.state, controls])

	useEffect(() => {
		if (active && terminal) terminal.focus()
	}, [active, terminal])

	return (
		<div className="term-view" ref={view}>
			{/* The terminal owns this element's children; React's stay beside it. */}
			<div className="term-screen" ref={host} />
			{status.state === 'starting' ? (
				<div className="term-banner" role="status">
					{status.detail}
				</div>
			) : null}
			{status.state === 'reconnecting' ? (
				<div className="term-banner" role="status">
					Reconnecting…
				</div>
			) : null}
			{status.state === 'exited' ? (
				<div className="term-banner" role="status">
					<span className="t">{status.reason}</span>
					<button
						type="button"
						className="btn sm"
						title={
							status.reason === AGENT_RUN_ENDED
								? "Open a new shell: in a fresh container, or in the agent's next run if one has started"
								: 'Open a new shell'
						}
						onClick={() => controls.current?.reconnect()}
					>
						Reconnect
					</button>
				</div>
			) : null}
		</div>
	)
}
