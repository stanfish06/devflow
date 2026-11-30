/**
 * The relay inside one API process: tests, and any stack without Redis (`KV_URL` unset). Watchers
 * and daemons connected to another API instance would not see these messages, so it is only right
 * for a single instance.
 */
import { Clock, Effect, Layer } from 'effect'

import {
	BROWSER_RELAY_TTL_SECONDS,
	BrowserRelay,
	type BrowserRelayBackend,
	makeBrowserRelay,
} from './browser-relay.service'

export const makeMemoryBrowserRelayBackend = (): BrowserRelayBackend => {
	const handlers = new Map<string, Set<(message: string) => void>>()
	const values = new Map<string, { readonly value: string; readonly expiresAt: number }>()
	const sets = new Map<string, { readonly members: Set<string>; expiresAt: number }>()
	return {
		publish: (channel, message) =>
			Effect.sync(() => {
				const receivers = Array.from(handlers.get(channel) ?? [])
				for (const handler of receivers) handler(message)
				return receivers.length
			}),
		subscribe: (channel, onMessage) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					let set = handlers.get(channel)
					if (set === undefined) {
						set = new Set()
						handlers.set(channel, set)
					}
					set.add(onMessage)
				}),
				() =>
					Effect.sync(() => {
						const set = handlers.get(channel)
						set?.delete(onMessage)
						if (set?.size === 0) handlers.delete(channel)
					}),
			).pipe(Effect.asVoid),
		set: (key, value) =>
			Effect.gen(function* () {
				if (value === null) {
					values.delete(key)
					return
				}
				const now = yield* Clock.currentTimeMillis
				values.set(key, { value, expiresAt: now + BROWSER_RELAY_TTL_SECONDS * 1_000 })
			}),
		get: (key) =>
			Effect.gen(function* () {
				const entry = values.get(key)
				if (entry === undefined) return null
				if (entry.expiresAt <= (yield* Clock.currentTimeMillis)) {
					values.delete(key)
					return null
				}
				return entry.value
			}),
		addMember: (key, member) =>
			Effect.gen(function* () {
				const expiresAt = (yield* Clock.currentTimeMillis) + BROWSER_RELAY_TTL_SECONDS * 1_000
				const entry = sets.get(key)
				if (entry === undefined) {
					sets.set(key, { members: new Set([member]), expiresAt })
					return
				}
				entry.members.add(member)
				entry.expiresAt = expiresAt
			}),
		takeMembers: (key) =>
			Effect.gen(function* () {
				const entry = sets.get(key)
				sets.delete(key)
				if (entry === undefined || entry.expiresAt <= (yield* Clock.currentTimeMillis)) return []
				return [...entry.members]
			}),
	}
}

export const BrowserRelayMemoryLive = Layer.sync(BrowserRelay, () => makeBrowserRelay(makeMemoryBrowserRelayBackend()))
