/**
 * The task browser relay's wire shapes. The daemon owns one Chromium per task and publishes its
 * status and screencast frames; the API fans them out to every watcher of the task, and carries
 * the user's commands back to the daemon that runs the task. Nothing here is persisted.
 */
import z from 'zod/v4'

export const BrowserStateSchema = z.enum(['stopped', 'starting', 'running'])
export type BrowserState = z.infer<typeof BrowserStateSchema>

export const BrowserStatusSchema = z.object({
	state: BrowserStateSchema,
	url: z.string().max(8_192).optional(),
	title: z.string().max(1_024).optional(),
	/** Why the last start failed, for a browser that is stopped because of it. */
	error: z.string().max(2_048).optional(),
})
export type BrowserStatus = z.infer<typeof BrowserStatusSchema>

/** A base64 JPEG screencast frame is far smaller than this; the cap keeps one bad frame from a 10 MB body. */
export const BROWSER_FRAME_MAX_BASE64_CHARS = 4 * 1024 * 1024

export const BrowserStatusEventSchema = z.object({
	type: z.literal('status'),
	taskId: z.uuid(),
	status: BrowserStatusSchema,
})

export const BrowserFrameEventSchema = z.object({
	type: z.literal('frame'),
	taskId: z.uuid(),
	jpegBase64: z.string().min(1).max(BROWSER_FRAME_MAX_BASE64_CHARS),
	/** The frame's size in CSS pixels of the page, which is what Phase 5 input coordinates use. */
	width: z.number().int().positive().max(16_384),
	height: z.number().int().positive().max(16_384),
	/** Per task and daemon run; a watcher drops a frame older than the one it drew. */
	seq: z.number().int().nonnegative(),
})

export const BrowserEventSchema = z.discriminatedUnion('type', [BrowserStatusEventSchema, BrowserFrameEventSchema])
export type BrowserStatusEvent = z.infer<typeof BrowserStatusEventSchema>
export type BrowserFrameEvent = z.infer<typeof BrowserFrameEventSchema>
export type BrowserEvent = z.infer<typeof BrowserEventSchema>

export const BrowserCommandSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('start') }),
	z.object({ type: z.literal('stop') }),
])
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>

/** A user command on its way to the daemon that runs the task. */
export const BrowserHostCommandSchema = z.object({
	taskId: z.uuid(),
	command: BrowserCommandSchema,
})
export type BrowserHostCommand = z.infer<typeof BrowserHostCommandSchema>

export const BROWSER_STOPPED_STATUS: BrowserStatus = { state: 'stopped' }
