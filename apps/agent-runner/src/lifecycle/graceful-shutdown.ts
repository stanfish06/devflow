import { Effect } from 'effect'

import { shutdownAllSessions } from '@/agents/claudecode/shutdown'
import { shutdownCodexAppServers } from '@/devflow/codex-app-server'
import type { DaemonRuntime } from '@/effects/runtime'
import { BrowserService } from '@/effects/services/browser/browser.service'
import { ClaudeSessions } from '@/effects/services/claude-sessions/claude-sessions.service'
import { sendShutdown } from '@/lib/heartbeat'
import type { ISyncService } from '@/lib/sync-service'
import logger from '@/logger'
import type { ORPCClient } from '@/orpc/client'

import { GRACEFUL_SHUTDOWN_TIMEOUT_MS } from './shutdown-deadline'

const SHUTDOWN_NOTIFICATION_TIMEOUT_MS = 2_000

const withTimeout = async (operation: Promise<unknown>, timeoutMs: number): Promise<void> => {
	let timeout: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => reject(new Error(`Operation timed out after ${timeoutMs}ms`)), timeoutMs)
			}),
		])
	} finally {
		if (timeout !== undefined) clearTimeout(timeout)
	}
}

type ShutdownOptions = {
	readonly orpc: ORPCClient
	readonly hostId: string
	readonly stopHeartbeat: () => void
	readonly stopOrphanDetection: () => void
	readonly syncService: ISyncService
	readonly stopSubscriptions: () => Promise<unknown> | void
	readonly stopSelfUpdate?: () => Promise<void>
	readonly stopCaptureSources?: () => Promise<void> | void
	readonly runtime: DaemonRuntime
	readonly notificationTimeoutMs?: number
}

/** Creates the daemon's ordered graceful shutdown operation. */
export const createGracefulShutdown = (options: ShutdownOptions) => {
	let shutdown: Promise<void> | undefined
	return (signal: string): Promise<void> => {
		if (shutdown !== undefined) return shutdown
		shutdown = (async () => {
			logger.info({ signal }, 'Received shutdown signal, interrupting running sessions')
			options.stopOrphanDetection()
			options.stopHeartbeat()

			const attempt = async (name: string, operation: () => unknown) => {
				try {
					await Promise.resolve(operation())
				} catch (error) {
					logger.error({ err: error, operation: name }, 'Graceful shutdown operation failed')
				}
			}

			await attempt('self_update', () => options.stopSelfUpdate?.())
			// An opening VM also has a registered session completion. Bound both waits together
			// so a stalled factory leaves time to notify the host and dispose the runtime.
			await attempt('session_drain', () =>
				withTimeout(
					Promise.all([
						attempt('codex_app_servers', shutdownCodexAppServers),
						attempt('sessions', async () => {
							await options.runtime.runPromise(
								Effect.gen(function* () {
									const claudeSessions = yield* ClaudeSessions
									yield* claudeSessions.shutdownActiveClaudeSessions
								}),
							)
							await shutdownAllSessions()
						}),
					]),
					GRACEFUL_SHUTDOWN_TIMEOUT_MS / 2,
				),
			)
			// After the sessions, so no agent tool call starts a browser again; before the runtime goes.
			await attempt('browsers', () =>
				withTimeout(
					options.runtime.runPromise(
						Effect.gen(function* () {
							const browsers = yield* BrowserService
							yield* browsers.stopAll
						}),
					),
					GRACEFUL_SHUTDOWN_TIMEOUT_MS / 5,
				),
			)
			await attempt('subscriptions', options.stopSubscriptions)
			await attempt('capture_sources', () => options.stopCaptureSources?.())
			await attempt('sync_service', options.syncService.shutdown.bind(options.syncService))
			await attempt('notification', () =>
				withTimeout(
					sendShutdown(options.orpc, options.hostId, 'Session failed due to daemon shutdown'),
					options.notificationTimeoutMs ?? SHUTDOWN_NOTIFICATION_TIMEOUT_MS,
				),
			)
			await attempt('runtime_dispose', () => options.runtime.dispose())
			logger.info('Graceful shutdown complete')
		})()
		return shutdown
	}
}
