import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { getExternalTestServicesConfig } from '@devflow/test-fixtures/external-test-services'

/** Use the launcher's dedicated test endpoints or the isolated test compose defaults. */
const args = process.argv.slice(2)
const sweeper = args[0] === '--sweeper'
if (sweeper) args.shift()
if (!args.length) throw new Error('Pass an API test path, optionally followed by Vitest filters.')
const config = getExternalTestServicesConfig()
const password = new URL(config.postgresAdminUrl).password
const secrets = [password, decodeURIComponent(password), config.electricSecret, new URL(config.kvUrl).password].filter(
	Boolean,
)
const child = spawn('bun', ['run', 'test', ...args], {
	cwd: join(import.meta.dirname, sweeper ? '../../session-sweeper' : '..'),
	env: {
		...process.env,
		DEVFLOW_TEST_POSTGRES_ADMIN_URL: config.postgresAdminUrl,
		DEVFLOW_TEST_POSTGRES_DATABASE_URL_TEMPLATE: config.postgresDatabaseUrlTemplate,
		DEVFLOW_TEST_ELECTRIC_URL: config.electricUrl,
		DEVFLOW_TEST_ELECTRIC_SECRET: config.electricSecret,
		DEVFLOW_TEST_KV_URL: config.kvUrl,
		DEVFLOW_TEST_DURABLE_STREAMS_ORIGIN: config.durableStreamsOrigin,
	},
	stdio: ['inherit', 'pipe', 'pipe'],
})
// The fixture's connection-error diagnostic includes the Postgres URL.
for (const stream of [child.stdout, child.stderr]) {
	createInterface({ input: stream }).on('line', (line: string) => {
		console.log(secrets.reduce((text, secret) => text.replaceAll(secret, '<redacted>'), line))
	})
}
child.on('exit', (code) => {
	process.exitCode = code ?? 1
})
