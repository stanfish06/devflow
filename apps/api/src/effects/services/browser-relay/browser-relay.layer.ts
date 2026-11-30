import { Config, Effect, Layer, Option } from 'effect'

import { BrowserRelayMemoryLive } from './browser-relay.memory'
import { BrowserRelayRedisLive } from './browser-relay.redis'

/**
 * Redis on `KV_URL` when it is set, so watchers and daemons may reach different API instances.
 * Without it the relay stays inside this process, which is right only for a single API instance.
 */
export const BrowserRelayLive = Layer.unwrap(
	Effect.gen(function* () {
		const url = yield* Config.option(Config.NonEmptyString('KV_URL'))
		if (Option.isNone(url)) {
			yield* Effect.logWarning('KV_URL is not set; the task browser relay works within this API instance only')
			return BrowserRelayMemoryLive
		}
		return BrowserRelayRedisLive(url.value)
	}),
)
