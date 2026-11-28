import type { ServerControl } from '@devflow/schemas/zod/terminal/protocol'
import { useEffect, useRef, useState } from 'react'

import { VITE_PUBLIC_SYNC_ORIGIN } from '@/collections/config'
import { useMountEffect } from '@/hooks/useMountEffect'
import { useAuth } from '@/integrations/devflow/local-authkit'
import { connectTerminal } from '@/minimalist/terminal/connection'
import { Terminal } from '@/minimalist/terminal/terminal'

type Opened = Extract<ServerControl, { t: 'opened' }>

type TerminalStatus =
	| { readonly state: 'connecting' }
	| { readonly state: 'open'; readonly opened: Opened | null }
	| { readonly state: 'exited'; readonly reason: string }

/**
 * The task's shell, docked under the centre column. It connects the first time the pane opens and
 * stays connected while the task page is mounted, so hiding the pane or opening an artifact doesn't
 * end the shell. A different session means a different shell.
 */
export function TerminalPane({ taskId, sessionId, active }: { taskId: string; sessionId?: string; active: boolean }) {
	const [status, setStatus] = useState<TerminalStatus>({ state: 'connecting' })
	const opened = status.state === 'open' ? status.opened : null
	let meta = 'connecting…'
	if (!sessionId) meta = 'start a session to open a terminal'
	else if (status.state === 'exited') meta = status.reason
	else if (opened) meta = opened.cwd
	return (
		<>
			<header className="term-head">
				<span className="t">Terminal</span>
				{opened ? (
					<span className="term-kind">{opened.kind === 'none' ? opened.target : opened.kind}</span>
				) : null}
				<span className="meta" title={meta}>
					{meta}
				</span>
				<span className="sp" />
			</header>
			{sessionId ? (
				<TerminalView
					key={sessionId}
					taskId={taskId}
					sessionId={sessionId}
					active={active}
					onStatus={setStatus}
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
	onStatus,
}: {
	taskId: string
	sessionId: string
	active: boolean
	onStatus: (status: TerminalStatus) => void
}) {
	const host = useRef<HTMLDivElement>(null)
	const [terminal, setTerminal] = useState<Terminal | null>(null)
	const [started, setStarted] = useState(active)
	if (active && !started) setStarted(true)
	const { getAccessToken } = useAuth()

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
				const element = host.current
				if (element) {
					instance.open(element)
					// e2e reads the screen through the element, since the canvas holds no text.
					Object.defineProperty(element, 'terminalText', { value: () => instance.text(), configurable: true })
				}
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
		let cancelled = false
		let exited = false
		let connection: ReturnType<typeof connectTerminal> | null = null
		const cleanups: Array<() => void> = []
		onStatus({ state: 'connecting' })
		void getAccessToken().then(
			(token) => {
				if (cancelled) return
				connection = connectTerminal(
					{
						syncOrigin: VITE_PUBLIC_SYNC_ORIGIN,
						taskId,
						sessionId,
						cols: terminal.cols,
						rows: terminal.rows,
					},
					token,
					{
						onBytes: (bytes) => terminal.write(bytes),
						onControl: (control) => {
							if (control.t === 'opened') {
								onStatus({ state: 'open', opened: control })
								return
							}
							exited = true
							onStatus({ state: 'exited', reason: control.reason })
						},
						onClose: ({ reason }) => {
							if (!cancelled && !exited) onStatus({ state: 'exited', reason: reason || 'disconnected' })
						},
					},
				)
				const live = connection
				cleanups.push(
					terminal.onData((bytes) => live.send(bytes)),
					terminal.onResize(({ cols, rows }) => live.resize(cols, rows)),
				)
			},
			(error: unknown) =>
				onStatus({ state: 'exited', reason: error instanceof Error ? error.message : String(error) }),
		)
		return () => {
			cancelled = true
			for (const cleanup of cleanups) cleanup()
			connection?.close()
		}
	}, [terminal, started, taskId, sessionId, getAccessToken, onStatus])

	useEffect(() => {
		if (active && terminal) terminal.focus()
	}, [active, terminal])

	return <div className="term-view" ref={host} />
}
