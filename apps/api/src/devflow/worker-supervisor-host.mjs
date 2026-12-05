// Tie workerd to the API's stdin pipe so an abrupt API exit also releases the SQLite directory.
import { spawn } from 'node:child_process'
import { unlinkSync, rmdirSync } from 'node:fs'
import { basename, join } from 'node:path'

const runtime = spawn(process.argv[2], process.argv.slice(3), { stdio: ['ignore', 'inherit', 'inherit'] })
// A script may be blocked in user code. Its last acknowledged checkpoint is already durable.
const stop = () => runtime.kill(process.env.DEVFLOW_SCRIPT_ATTEMPT === '1' ? 'SIGKILL' : 'SIGTERM')
process.stdin.on('end', stop).resume()
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
runtime.on('error', (error) => {
	console.error(error)
	process.exit(1)
})
runtime.on('exit', (code, signal) => {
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
