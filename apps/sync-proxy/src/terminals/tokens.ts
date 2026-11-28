import { TERMINAL_BEARER_PREFIX, TERMINAL_SUBPROTOCOL } from '@devflow/schemas/zod/terminal/protocol'

export interface OfferedProtocols {
	/** Whether the client offered the terminal subprotocol. */
	readonly terminal: boolean
	/** The JWT offered as `devflow.bearer.<jwt>`, or null. */
	readonly bearer: string | null
}

/**
 * Read the subprotocols a client offered. Browsers can't set an Authorization header on a WebSocket,
 * so the token travels as a second subprotocol, which keeps it out of URLs and proxy access logs.
 */
export function offeredProtocols(header: string | string[] | undefined): OfferedProtocols {
	const values = (Array.isArray(header) ? header.join(',') : (header ?? ''))
		.split(',')
		.map((value) => value.trim())
		.filter(Boolean)
	const bearer = values
		.find((value) => value.startsWith(TERMINAL_BEARER_PREFIX))
		?.slice(TERMINAL_BEARER_PREFIX.length)
	return { terminal: values.includes(TERMINAL_SUBPROTOCOL), bearer: bearer ? bearer : null }
}
