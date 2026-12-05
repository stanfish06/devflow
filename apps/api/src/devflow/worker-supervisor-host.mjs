// Tie workerd to the API's stdin pipe so an abrupt API exit also releases the SQLite directory.
import { spawn } from 'node:child_process'
import { unlinkSync, rmdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createRequire } from 'node:module'

const attempt = process.env.DEVFLOW_SCRIPT_ATTEMPT === '1'
// Hold a filesystem lock until workerd exits. SQLite releases it automatically on process loss.
let owner
if (!attempt) {
	const require = createRequire(import.meta.url)
	const Database = process.versions.bun ? require('bun:sqlite').Database : require('node:sqlite').DatabaseSync
	owner = new Database(join(process.cwd(), '.supervisor-owner.sqlite'))
	try {
		owner.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
	} catch (error) {
		console.error('Cannot acquire the worker state directory for this supervisor:', error.message)
		process.exit(1)
	}
}
const [binary, ...args] = process.argv.slice(2)
// Apply the data-segment limit before workerd starts; the submitted code never runs in the API process.
const runtime =
	attempt && process.platform === 'linux'
		? spawn('/bin/sh', ['-c', `set -e
ulimit -c 0
current=$(ulimit -S -d)
if [ "$current" = unlimited ] || [ "$current" -gt 1048576 ]; then ulimit -d 1048576; fi
exec "$@"`, 'worker-attempt', binary, ...args], {
				stdio: ['ignore', 'inherit', 'inherit'],
			})
		: spawn(binary, args, { stdio: ['ignore', 'inherit', 'inherit'] })
// A script may be blocked in user code. Its last acknowledged checkpoint is already durable.
let escalation
const stop = () => {
	if (runtime.exitCode !== null || runtime.signalCode !== null) return
	if (process.env.DEVFLOW_SCRIPT_ATTEMPT === '1') {
		runtime.kill('SIGKILL')
		return
	}
	runtime.kill('SIGTERM')
	if (!escalation) escalation = setTimeout(() => runtime.kill('SIGKILL'), 2000).unref()
}
process.stdin.on('end', stop).resume()
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
runtime.on('error', (error) => {
	console.error(error)
	process.exit(1)
})
runtime.on('exit', (code, signal) => {
	owner?.close()
	clearTimeout(escalation)
	if (process.env.DEVFLOW_SCRIPT_ATTEMPT === '1' && basename(process.cwd()).startsWith('devflow-script-')) {
		// The API's finally block cannot run after SIGKILL; remove this attempt's own files.
		for (const file of ['attempt.capnp', 'entry.js', 'script.js']) {
			try {
				unlinkSync(join(process.cwd(), file))
			} catch (error) {
				if (error.code !== 'ENOENT') throw error
			}
		}
		try {
			rmdirSync(process.cwd())
		} catch (error) {
			if (error.code !== 'ENOENT') throw error
		}
	}
	if (signal && process.env.DEVFLOW_SCRIPT_ATTEMPT === '1') {
		// Preserve signal death for the executor so its lease can recover.
		process.off('SIGTERM', stop)
		process.off('SIGINT', stop)
		process.kill(process.pid, signal)
		return
	}
	process.exit(code ?? 1)
})
