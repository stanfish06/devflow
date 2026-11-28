/**
 * The relay across API instances, over Redis pub/sub on `KV_URL`. Each task has a channel for its
 * events and keys for its last status and frame; each host has a channel for its commands and a set
 * of the tasks it published a status for. One connection
 * publishes and reads statuses; a second one, in subscriber mode, carries every subscription of
 * this instance.
 */
import { Effect, Layer } from 'effect'
import Redis from 'ioredis'

import { logger } from '../../../logger'
import {
	BROWSER_RELAY_TTL_SECONDS,
	BrowserRelay,
	type BrowserRelayBackend,
	BrowserRelayError,
	makeBrowserRelay,
} from './browser-relay.service'

const COMMAND_TIMEOUT_MS = 2_000
const ERROR_LOG_INTERVAL_MS = 30_000

const connect = (url: string, role: 'publisher' | 'subscriber') => {
	const client = new Redis(url, {
		commandTimeout: COMMAND_TIMEOUT_MS,
		maxRetriesPerRequest: 1,
		connectionName: `devflow-api-browser-relay-${role}`,
	})
	// ioredis reconnects on its own and reports every failed attempt; one line per interval is enough.
	let lastLogged = 0
	client.on('error', (error: Error) => {
		const now = Date.now()
		if (now - lastLogged < ERROR_LOG_INTERVAL_MS) return
		lastLogged = now
		logger.warn('Browser relay Redis connection error', error, { role })
	})
	return client
}

export const makeRedisBrowserRelayBackend = (publisher: Redis, subscriber: Redis): BrowserRelayBackend => {
	const handlers = new Map<string, Set<(message: string) => void>>()
	const subscribed = new Map<string, Promise<unknown>>()
	subscriber.on('message', (channel: string, message: string) => {
		for (const handler of handlers.get(channel) ?? []) handler(message)
	})

	const attempt = <A>(operation: string, run: () => Promise<A>) =>
		Effect.tryPromise({ try: run, catch: (cause) => new BrowserRelayError({ operation, cause }) })

	return {
		publish: (channel, message) => attempt('publish', () => publisher.publish(channel, message)),
		subscribe: (channel, onMessage) =>
			Effect.acquireRelease(
				attempt('subscribe', async () => {
					let set = handlers.get(channel)
					if (set === undefined) {
						set = new Set()
						handlers.set(channel, set)
						subscribed.set(channel, subscriber.subscribe(channel))
					}
					set.add(onMessage)
					try {
						await subscribed.get(channel)
					} catch (error) {
						set.delete(onMessage)
						if (set.size === 0) {
							handlers.delete(channel)
							subscribed.delete(channel)
						}
						throw error
					}
				}),
				() =>
					Effect.promise(async () => {
						const set = handlers.get(channel)
						set?.delete(onMessage)
						if (set?.size !== 0) return
						handlers.delete(channel)
						subscribed.delete(channel)
						await subscriber.unsubscribe(channel).catch(() => undefined)
					}),
			),
		set: (key, value) =>
			value === null
				? attempt('delete', () => publisher.del(key)).pipe(Effect.asVoid)
				: attempt('set', () => publisher.set(key, value, 'EX', BROWSER_RELAY_TTL_SECONDS)).pipe(Effect.asVoid),
		get: (key) => attempt('get', () => publisher.get(key)),
		addMember: (key, member) =>
			attempt('add member', () =>
				publisher.multi().sadd(key, member).expire(key, BROWSER_RELAY_TTL_SECONDS).exec(),
			).pipe(Effect.asVoid),
		takeMembers: (key) =>
			attempt('take members', async () => {
				const results = await publisher.multi().smembers(key).del(key).exec()
				const [error, members] = results?.[0] ?? [null, []]
				if (error) throw error
				return Array.isArray(members)
					? members.filter((member): member is string => typeof member === 'string')
					: []
			}),
	}
}

export const BrowserRelayRedisLive = (url: string) =>
	Layer.effect(
		BrowserRelay,
		Effect.gen(function* () {
			const [publisher, subscriber] = yield* Effect.acquireRelease(
				Effect.sync(() => [connect(url, 'publisher'), connect(url, 'subscriber')] as const),
				(clients) =>
					Effect.promise(() =>
						Promise.all(clients.map((client) => client.quit().catch(() => client.disconnect()))),
					),
			)
			return makeBrowserRelay(makeRedisBrowserRelayBackend(publisher, subscriber))
		}),
	)
