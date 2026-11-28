import { Globe, Square } from 'lucide-react'
import { useRef, useState } from 'react'

import { type BrowserFrame, type BrowserStatus, useTaskBrowser, useTaskBrowserFrames } from '@/minimalist/lib/browser'

/**
 * The task's browser in the center of the task page: the daemon's Chromium as a live screencast.
 * The agent and the user share it; here the user can start and stop it.
 */
export function BrowserPanel({ taskId }: { taskId: string }) {
	const { status, connected, unavailable, send } = useTaskBrowser(taskId)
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
	const state = status?.state
	const live = state === 'running' || state === 'starting'
	return (
		<section className="browser-pane" aria-label="Task browser">
			<div className="browser-toolbar">
				<div className="browser-url mono" title={status?.url}>
					<Globe className="i sm" strokeWidth={1.6} />
					<span className="t">{state === 'running' ? status?.url || 'about:blank' : ''}</span>
				</div>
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
				<BrowserViewport taskId={taskId} title={status?.title} />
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
	if (status.state === 'running') return 'Running'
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

/** The live frames, drawn as they arrive; a frame that decodes after a newer one is skipped. */
function BrowserViewport({ taskId, title }: { taskId: string; title?: string }) {
	const canvas = useRef<HTMLCanvasElement>(null)
	const drawn = useRef(0)
	const [size, setSize] = useState<{ width: number; height: number } | null>(null)
	useTaskBrowserFrames(taskId, (frame) => {
		const token = ++drawn.current
		void decodeFrame(frame).then((bitmap) => {
			const target = canvas.current
			if (bitmap === null) return
			if (token !== drawn.current || target === null) {
				bitmap.close?.()
				return
			}
			if (target.width !== frame.width) target.width = frame.width
			if (target.height !== frame.height) target.height = frame.height
			target.getContext('2d')?.drawImage(bitmap, 0, 0, frame.width, frame.height)
			bitmap.close?.()
			setSize((current) =>
				current?.width === frame.width && current.height === frame.height
					? current
					: { width: frame.width, height: frame.height },
			)
		})
	})
	return (
		<>
			<div className="browser-viewport">
				<canvas
					ref={canvas}
					className="browser-canvas"
					role="img"
					aria-label={title ? `Live view of ${title}` : 'Live view of the task browser'}
				/>
			</div>
			<div className="browser-foot mono">{size ? <span>{`${size.width}×${size.height}`}</span> : null}</div>
		</>
	)
}

async function decodeFrame(frame: BrowserFrame): Promise<ImageBitmap | null> {
	try {
		const binary = atob(frame.jpegBase64)
		const bytes = new Uint8Array(binary.length)
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
		return await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
	} catch {
		return null
	}
}
