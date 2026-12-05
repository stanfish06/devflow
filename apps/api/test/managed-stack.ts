import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** Run named procedure tests using the local launcher's services. createTestDb gives each file its own database. */
const args = process.argv.slice(2)
const sweeper = args[0] === '--sweeper'
if (sweeper) args.shift()
if (!args.length) throw new Error('Pass an API test path, optionally followed by Vitest filters.')
const configPath = join(process.env.DEVFLOW_HOME ?? join(homedir(), '.devflow'), 'config.json')
const config: { httpsPort?: number; postgresPassword: string; electricSecret: string } = JSON.parse(
	await readFile(configPath, 'utf8'),
)
const offset = Number(process.env.DEVFLOW_HTTPS_PORT ?? config.httpsPort ?? 47443) - 47443
const password = encodeURIComponent(config.postgresPassword)
const databaseBase = `postgresql://postgres:${password}@127.0.0.1:${47432 + offset}/`
const child = spawn('bun', ['run', 'test', ...args], {
	cwd: join(import.meta.dirname, sweeper ? '../../session-sweeper' : '..'),
	env: {
		...process.env,
		DEVFLOW_TEST_POSTGRES_ADMIN_URL: databaseBase + 'postgres',
		DEVFLOW_TEST_POSTGRES_DATABASE_URL_TEMPLATE: databaseBase + '{database}',
		DEVFLOW_TEST_ELECTRIC_URL: `http://127.0.0.1:${47300 + offset}`,
		DEVFLOW_TEST_ELECTRIC_SECRET: config.electricSecret,
		DEVFLOW_TEST_KV_URL: `redis://127.0.0.1:${47379 + offset}`,
		DEVFLOW_TEST_DURABLE_STREAMS_ORIGIN: `http://127.0.0.1:${47642 + offset}`,
	},
	stdio: ['inherit', 'pipe', 'pipe'],
})
// The fixture's connection-error diagnostic includes the Postgres URL.
for (const stream of [child.stdout, child.stderr]) {
	createInterface({ input: stream }).on('line', (line: string) => {
		console.log(
			line
				.replaceAll(password, '<redacted>')
				.replaceAll(config.postgresPassword, '<redacted>')
				.replaceAll(config.electricSecret, '<redacted>'),
		)
	})
}
child.on('exit', (code) => {
	process.exitCode = code ?? 1
})
