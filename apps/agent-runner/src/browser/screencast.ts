/**
 * The live view of a task browser: CDP `Page.startScreencast`. Chromium sends a JPEG whenever the
 * page repaints, and sends the next one only after the previous is acknowledged, so a frame is
 * acknowledged as soon as it arrives and the relay keeps only the newest per tick.
 */
import type { CDPSession, Page } from 'playwright-core'

export interface ScreencastFrame {
	readonly jpegBase64: string
	/** The page's size in CSS pixels; the JPEG itself may be scaled down to `maxWidth`. */
	readonly width: number
	readonly height: number
}

export interface Screencast {
	stop(): Promise<void>
}

export const SCREENCAST_OPTIONS = { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1280 } as const

/** The slice of a CDP session the screencast uses, so tests can drive it without Chromium. */
export type ScreencastSession = Pick<CDPSession, 'send' | 'on' | 'detach'>

export async function startScreencastOn(
	session: ScreencastSession,
	onFrame: (frame: ScreencastFrame) => void,
): Promise<Screencast> {
	let stopped = false
	session.on('Page.screencastFrame', (event) => {
		if (stopped) return
		session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
		onFrame({
			jpegBase64: event.data,
			width: Math.max(1, Math.round(event.metadata.deviceWidth)),
			height: Math.max(1, Math.round(event.metadata.deviceHeight)),
		})
	})
	await session.send('Page.startScreencast', SCREENCAST_OPTIONS)
	return {
		stop: async () => {
			if (stopped) return
			stopped = true
			await session.send('Page.stopScreencast').catch(() => undefined)
			await session.detach().catch(() => undefined)
		},
	}
}

export async function startScreencast(page: Page, onFrame: (frame: ScreencastFrame) => void): Promise<Screencast> {
	const session = await page.context().newCDPSession(page)
	try {
		return await startScreencastOn(session, onFrame)
	} catch (error) {
		await session.detach().catch(() => undefined)
		throw error
	}
}
