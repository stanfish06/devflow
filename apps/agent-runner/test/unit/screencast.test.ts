import { describe, expect, it } from 'vitest'

import {
	SCREENCAST_OPTIONS,
	type ScreencastFrame,
	type ScreencastSession,
	startScreencastOn,
} from '@/browser/screencast'

/** A CDP session that records what was sent and lets the test fire `Page.screencastFrame`. */
function makeFakeSession() {
	const sent: Array<{ method: string; params?: unknown }> = []
	let onFrame: ((event: unknown) => void) | undefined
	let detached = false
	const session = {
		send: async (method: string, params?: unknown) => {
			sent.push(params === undefined ? { method } : { method, params })
			return {}
		},
		on: (event: string, listener: (event: unknown) => void) => {
			if (event === 'Page.screencastFrame') onFrame = listener
			return session
		},
		detach: async () => {
			detached = true
		},
	}
	return {
		session: session as unknown as ScreencastSession,
		sent,
		detached: () => detached,
		frame: (sessionId: number, deviceWidth = 1280, deviceHeight = 800) =>
			onFrame?.({ data: `jpeg-${sessionId}`, sessionId, metadata: { deviceWidth, deviceHeight } }),
	}
}

describe('startScreencastOn', () => {
	it('starts a JPEG screencast about 1280 px wide at quality 60', async () => {
		const fake = makeFakeSession()
		await startScreencastOn(fake.session, () => undefined)
		expect(fake.sent).toEqual([{ method: 'Page.startScreencast', params: SCREENCAST_OPTIONS }])
		expect(SCREENCAST_OPTIONS).toMatchObject({ format: 'jpeg', quality: 60, maxWidth: 1280 })
	})

	it('acknowledges every frame at once and hands it on with the page size', async () => {
		const fake = makeFakeSession()
		const frames: ScreencastFrame[] = []
		await startScreencastOn(fake.session, (frame) => frames.push(frame))
		fake.frame(1)
		fake.frame(2, 1280.4, 799.6)

		expect(frames).toEqual([
			{ jpegBase64: 'jpeg-1', width: 1280, height: 800 },
			{ jpegBase64: 'jpeg-2', width: 1280, height: 800 },
		])
		expect(fake.sent.slice(1)).toEqual([
			{ method: 'Page.screencastFrameAck', params: { sessionId: 1 } },
			{ method: 'Page.screencastFrameAck', params: { sessionId: 2 } },
		])
	})

	it('stops the screencast and detaches once, and ignores frames after', async () => {
		const fake = makeFakeSession()
		const frames: ScreencastFrame[] = []
		const screencast = await startScreencastOn(fake.session, (frame) => frames.push(frame))
		await screencast.stop()
		await screencast.stop()
		fake.frame(3)

		expect(frames).toEqual([])
		expect(fake.sent.filter((call) => call.method === 'Page.stopScreencast')).toHaveLength(1)
		expect(fake.detached()).toBe(true)
	})
})
