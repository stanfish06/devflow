// Tie workerd to the API's stdin pipe so an abrupt API exit also releases the SQLite directory.
import { spawn } from 'node:child_process'

const runtime = spawn(process.argv[2], process.argv.slice(3), { stdio: ['ignore', 'inherit', 'inherit'] })
const stop = () => runtime.kill('SIGTERM')
process.stdin.on('end', stop).resume()
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
runtime.on('error', (error) => {
	console.error(error)
	process.exit(1)
})
runtime.on('exit', (code) => process.exit(code ?? 1))
