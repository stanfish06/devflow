import z from 'zod/v4'

import { TaskSandboxSchema } from '../host/agent-sandbox'

/**
 * The task terminal's wire protocol. Three parties share it:
 *
 * - client ⇄ relay (apps/sync-proxy): one WebSocket per terminal. Binary frames carry raw terminal
 *   bytes; text frames carry the JSON controls below.
 * - relay ⇄ daemon (apps/agent-runner): one WebSocket per host, multiplexed by channel id. Binary
 *   frames are `[16-byte channel id][payload]`; text frames carry {@link HostControl}.
 *
 * Bytes and controls are told apart by frame type, never by sniffing the payload.
 */

/** The subprotocol both ends of a client socket agree on. */
export const TERMINAL_SUBPROTOCOL = 'devflow.terminal.v1'

/**
 * Browsers can't set headers on a WebSocket, so the client offers its JWT as a second subprotocol,
 * `devflow.bearer.<jwt>`. The relay never echoes it back.
 */
export const TERMINAL_BEARER_PREFIX = 'devflow.bearer.'

/** The daemon's endpoint and the client's endpoint on the relay. */
export const TERMINAL_DAEMON_PATH = '/terminals/daemon'
export const TERMINAL_CONNECT_PATH = '/terminals/connect'

/** Where the shell runs, shown in the pane header. */
export const TERMINAL_TARGETS = ['host', 'vm', 'agent container', 'fresh container (agent idle)'] as const
export const TerminalTargetSchema = z.enum(TERMINAL_TARGETS)
export type TerminalTarget = z.infer<typeof TerminalTargetSchema>

/** A terminal size in cells. */
export const TERMINAL_MAX_DIMENSION = 1000
const DimensionSchema = z.number().int().min(1).max(TERMINAL_MAX_DIMENSION)

/** The relay mints one per client socket; the daemon maps it to a PTY. 16 bytes, as 32 hex digits. */
export const TERMINAL_CHANNEL_ID_BYTES = 16
export const TerminalChannelIdSchema = z.string().regex(/^[0-9a-f]{32}$/)

// client → relay
export const ClientResizeSchema = z.strictObject({
	t: z.literal('resize'),
	cols: DimensionSchema,
	rows: DimensionSchema,
})
/** End the shell for good (a detached socket keeps it running). */
export const ClientCloseSchema = z.strictObject({ t: z.literal('close') })
/** End the shell and start a fresh one on the same channels. */
export const ClientRestartSchema = z.strictObject({ t: z.literal('restart') })
export const ClientControlSchema = z.discriminatedUnion('t', [
	ClientResizeSchema,
	ClientCloseSchema,
	ClientRestartSchema,
])
export type ClientControl = z.infer<typeof ClientControlSchema>

// relay → client
/**
 * The shell is on its way but its sandbox isn't up yet (a VM booting); `detail` says what is
 * happening, e.g. "Starting VM devflow-task-…". `opened` follows, or `exited` if it never comes up.
 */
export const StartingControlSchema = z.strictObject({
	t: z.literal('starting'),
	detail: z.string().max(500),
})
/** A fresh shell started on this channel. */
export const OpenedControlSchema = z.strictObject({
	t: z.literal('opened'),
	kind: TaskSandboxSchema,
	cwd: z.string(),
	target: TerminalTargetSchema,
})
/** The reply variant of `opened` for a shell that was already running: its recent output follows. */
export const AttachControlSchema = OpenedControlSchema.extend({ t: z.literal('attach') })
export const ExitedControlSchema = z.strictObject({
	t: z.literal('exited'),
	code: z.number().int().nullable(),
	reason: z.string(),
})
export const ServerControlSchema = z.discriminatedUnion('t', [
	StartingControlSchema,
	OpenedControlSchema,
	AttachControlSchema,
	ExitedControlSchema,
])
export type ServerControl = z.infer<typeof ServerControlSchema>

// relay ⇄ daemon
export const HostOpenSchema = z.strictObject({
	t: z.literal('open'),
	id: TerminalChannelIdSchema,
	taskId: z.uuid(),
	sessionId: z.uuid(),
	userId: z.string().min(1),
	cols: DimensionSchema,
	rows: DimensionSchema,
	/**
	 * Reattach to the running shell or fail; never start one. A client that lost its socket asks for
	 * this, so a shell that ended meanwhile shows as ended instead of being silently replaced.
	 */
	attachOnly: z.boolean().optional(),
})
export const HostResizeSchema = z.strictObject({
	t: z.literal('resize'),
	id: TerminalChannelIdSchema,
	cols: DimensionSchema,
	rows: DimensionSchema,
})
/** End the channel's shell. */
export const HostCloseSchema = z.strictObject({ t: z.literal('close'), id: TerminalChannelIdSchema })
/** The channel's socket went away; its shell keeps running. */
export const HostDetachSchema = z.strictObject({ t: z.literal('detach'), id: TerminalChannelIdSchema })
/** End the channel's shell and start a fresh one on every channel attached to it. */
export const HostRestartSchema = z.strictObject({ t: z.literal('restart'), id: TerminalChannelIdSchema })
export const HostStartingSchema = StartingControlSchema.extend({ id: TerminalChannelIdSchema })
export const HostOpenedSchema = OpenedControlSchema.extend({ id: TerminalChannelIdSchema })
export const HostAttachSchema = AttachControlSchema.extend({ id: TerminalChannelIdSchema })
export const HostExitedSchema = ExitedControlSchema.extend({ id: TerminalChannelIdSchema })
export const HostControlSchema = z.discriminatedUnion('t', [
	HostOpenSchema,
	HostResizeSchema,
	HostCloseSchema,
	HostDetachSchema,
	HostRestartSchema,
	HostStartingSchema,
	HostOpenedSchema,
	HostAttachSchema,
	HostExitedSchema,
])
export type HostControl = z.infer<typeof HostControlSchema>
export type HostOpen = z.infer<typeof HostOpenSchema>

function parseJson<A>(schema: z.ZodType<A>, text: string): A | null {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		return null
	}
	const parsed = schema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/** A client control frame, or null for anything that isn't one. */
export const parseClientControl = (text: string): ClientControl | null => parseJson(ClientControlSchema, text)
/** A server control frame, or null for anything that isn't one. */
export const parseServerControl = (text: string): ServerControl | null => parseJson(ServerControlSchema, text)
/** A host control frame, or null for anything that isn't one. */
export const parseHostControl = (text: string): HostControl | null => parseJson(HostControlSchema, text)

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))

/** `[16-byte channel id][payload]`, the daemon socket's binary frame. */
export function encodeChannelFrame(id: string, bytes: Uint8Array): Uint8Array {
	if (!TerminalChannelIdSchema.safeParse(id).success) throw new Error(`Invalid terminal channel id: ${id}`)
	const frame = new Uint8Array(TERMINAL_CHANNEL_ID_BYTES + bytes.length)
	for (let index = 0; index < TERMINAL_CHANNEL_ID_BYTES; index++)
		frame[index] = Number.parseInt(id.slice(index * 2, index * 2 + 2), 16)
	frame.set(bytes, TERMINAL_CHANNEL_ID_BYTES)
	return frame
}

/** The channel id and payload of a daemon socket binary frame, or null when it is too short to hold an id. */
export function decodeChannelFrame(frame: Uint8Array): { id: string; bytes: Uint8Array } | null {
	if (frame.length < TERMINAL_CHANNEL_ID_BYTES) return null
	let id = ''
	for (let index = 0; index < TERMINAL_CHANNEL_ID_BYTES; index++) id += HEX[frame[index] ?? 0]
	return { id, bytes: frame.subarray(TERMINAL_CHANNEL_ID_BYTES) }
}
