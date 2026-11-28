/**
 * The task browser relay's wire shapes. The daemon owns one Chromium per task and publishes its
 * status and screencast frames; the API fans them out to every watcher of the task, and carries
 * the user's commands back to the daemon that runs the task. Nothing here is persisted.
 */
import z from 'zod/v4'

/**
 * `crashed`: Chromium exited without being asked to. Nothing restarts it; the agent or the user
 * restarts it, which reopens the profile and the last page.
 */
export const BrowserStateSchema = z.enum(['stopped', 'starting', 'running', 'crashed'])
export type BrowserState = z.infer<typeof BrowserStateSchema>

export const BrowserAgentSchema = z.enum(['claude', 'codex'])
export type BrowserAgent = z.infer<typeof BrowserAgentSchema>

/**
 * Who may act on the page. `idle`: the user browses freely. `agent`: an agent tool call holds the
 * page, and the pane blocks the user's input. `user`: the user took control, and agent calls wait.
 */
export const BrowserDriverSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('idle') }),
	z.object({ kind: z.literal('agent'), agent: BrowserAgentSchema }),
	z.object({ kind: z.literal('user') }),
])
export type BrowserDriver = z.infer<typeof BrowserDriverSchema>

/**
 * Trouble on the page the browser shows, for the pane's footer: console errors (uncaught
 * exceptions included) and requests that failed or got an HTTP error. Both count from the last
 * page load; the agent reads the messages themselves with `browser_console` and `browser_network`.
 */
export const BrowserDiagnosticsSchema = z.object({
	consoleErrors: z.number().int().nonnegative(),
	failedRequests: z.number().int().nonnegative(),
})
export type BrowserDiagnostics = z.infer<typeof BrowserDiagnosticsSchema>

export const BrowserStatusSchema = z.object({
	state: BrowserStateSchema,
	url: z.string().max(8_192).optional(),
	title: z.string().max(1_024).optional(),
	/** Why the last start failed, for a browser that is stopped because of it, or why it crashed. */
	error: z.string().max(2_048).optional(),
	/** Who drives a running browser; absent reads as idle. */
	driver: BrowserDriverSchema.optional(),
	/** A running browser's page diagnostics; absent reads as none. */
	diagnostics: BrowserDiagnosticsSchema.optional(),
	/**
	 * Whether the daemon of the task's host is online. The API sets it on what it sends watchers;
	 * daemons leave it out. While it is false, the status is the last one the host sent.
	 */
	hostOnline: z.boolean().optional(),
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
	/** The frame's size in CSS pixels of the page, which is what input coordinates use. */
	width: z.number().int().positive().max(16_384),
	height: z.number().int().positive().max(16_384),
	/** Per task and daemon run; a watcher drops a frame older than the one it drew. */
	seq: z.number().int().nonnegative(),
})

export const BrowserEventSchema = z.discriminatedUnion('type', [BrowserStatusEventSchema, BrowserFrameEventSchema])
export type BrowserStatusEvent = z.infer<typeof BrowserStatusEventSchema>
export type BrowserFrameEvent = z.infer<typeof BrowserFrameEventSchema>
export type BrowserEvent = z.infer<typeof BrowserEventSchema>

/** The modifier keys held during an input, as CDP's bit mask: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export const BROWSER_MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const
const ModifiersSchema = z.number().int().min(0).max(15)
/** A point on the page, in the frame's CSS pixels (the frame event's `width` × `height`). */
const CoordinateSchema = z.number().finite().min(-16_384).max(16_384)
const WheelDeltaSchema = z.number().finite().min(-100_000).max(100_000)

export const BrowserMouseInputSchema = z.object({
	type: z.literal('mouse'),
	action: z.enum(['move', 'down', 'up']),
	x: CoordinateSchema,
	y: CoordinateSchema,
	button: z.enum(['left', 'middle', 'right']).optional(),
	/** 1 for a click, 2 for the second press of a double click. */
	clickCount: z.number().int().min(0).max(3).optional(),
	modifiers: ModifiersSchema,
})

export const BrowserWheelInputSchema = z.object({
	type: z.literal('wheel'),
	x: CoordinateSchema,
	y: CoordinateSchema,
	/** In CSS pixels. */
	deltaX: WheelDeltaSchema,
	deltaY: WheelDeltaSchema,
	modifiers: ModifiersSchema,
})

export const BrowserKeyInputSchema = z.object({
	type: z.literal('key'),
	action: z.enum(['down', 'up']),
	/** `KeyboardEvent.key`: a character, or a named key such as `Enter` or `ArrowLeft`. */
	key: z.string().min(1).max(32),
	modifiers: ModifiersSchema,
})

/** Text inserted as is, for a paste. */
export const BrowserTextInputSchema = z.object({
	type: z.literal('text'),
	text: z.string().min(1).max(16_384),
})

export const BrowserInputEventSchema = z.discriminatedUnion('type', [
	BrowserMouseInputSchema,
	BrowserWheelInputSchema,
	BrowserKeyInputSchema,
	BrowserTextInputSchema,
])
export type BrowserMouseInput = z.infer<typeof BrowserMouseInputSchema>
export type BrowserWheelInput = z.infer<typeof BrowserWheelInputSchema>
export type BrowserKeyInput = z.infer<typeof BrowserKeyInputSchema>
export type BrowserTextInput = z.infer<typeof BrowserTextInputSchema>
export type BrowserInputEvent = z.infer<typeof BrowserInputEventSchema>

/**
 * Inputs travel in batches: the pane sends what queued up while its last command was in flight,
 * so they arrive in order however slow the round trip.
 */
export const BROWSER_INPUT_BATCH_MAX = 64

export const BrowserCommandSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('start') }),
	z.object({ type: z.literal('stop') }),
	/** Stops a running browser and starts it again; a crashed or stopped one just starts. */
	z.object({ type: z.literal('restart') }),
	z.object({ type: z.literal('navigate'), url: z.string().min(1).max(8_192) }),
	z.object({ type: z.literal('back') }),
	z.object({ type: z.literal('forward') }),
	z.object({ type: z.literal('reload') }),
	z.object({
		type: z.literal('input'),
		events: z.array(BrowserInputEventSchema).min(1).max(BROWSER_INPUT_BATCH_MAX),
	}),
	z.object({ type: z.literal('take-control') }),
	z.object({ type: z.literal('release-control') }),
])
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>

/** A user command on its way to the daemon that runs the task. */
export const BrowserHostCommandSchema = z.object({
	taskId: z.uuid(),
	command: BrowserCommandSchema,
})
export type BrowserHostCommand = z.infer<typeof BrowserHostCommandSchema>

export const BROWSER_STOPPED_STATUS: BrowserStatus = { state: 'stopped' }
