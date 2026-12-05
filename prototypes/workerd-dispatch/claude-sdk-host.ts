import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { query as Query } from '../../apps/agent-runner/node_modules/@anthropic-ai/claude-agent-sdk'

// Resolve the same SDK installation used by DevFlow's agent runner.
const runnerRequire = createRequire(join(import.meta.dir, '../../apps/agent-runner/package.json'))
const { query }: { query: typeof Query } = await import(runnerRequire.resolve('@anthropic-ai/claude-agent-sdk'))
const executable = Bun.which('claude')
if (!executable) throw new Error('Claude Code executable missing')
const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

const owned = process.env.PROTOTYPE_SDK_SESSION
const token = process.env.PROTOTYPE_TOKEN
if (!owned || !sessionId.test(owned) || !token) throw new Error('Missing run-specific SDK session or host token')

Bun.serve({
	hostname: '127.0.0.1',
	port: Number(process.argv[2]),
	idleTimeout: 150,
	async fetch(request) {
		if (request.headers.get('authorization') !== 'Bearer ' + token) return new Response(null, { status: 401 })
		const path = new URL(request.url).pathname
		if (request.method === 'GET' && path.startsWith('/transcripts/')) {
			const id = path.slice('/transcripts/'.length)
			if (id !== owned) return new Response(null, { status: 400 })
			// Resolve the native file only after Claude has written it.
			if (!existsSync(projects)) return new Response(null, { status: 404 })
			for await (const transcript of new Bun.Glob(`*/${id}.jsonl`).scan({ cwd: projects, absolute: true })) {
				return Response.json({ transcript })
			}
			return new Response(null, { status: 404 })
		}
		if (request.method !== 'POST' || path !== '/turn') return new Response(null, { status: 404 })
		const body = await request.json().catch(() => null)
		if (!body || typeof body !== 'object') return new Response('Invalid SDK turn', { status: 400 })
		const { session, message, resume } = body
		if (typeof message !== 'string' || session !== owned || typeof resume !== 'boolean') {
			return new Response('Invalid SDK turn', { status: 400 })
		}
		const abortController = new AbortController()
		const cancel = () => abortController.abort()
		request.signal.addEventListener('abort', cancel, { once: true })
		const conversation = query({
			prompt: message,
			options: {
				abortController,
				cwd: process.cwd(),
				model: process.env.DEVFLOW_CLAUDE_MODEL ?? 'haiku',
				pathToClaudeCodeExecutable: executable,
				resume: resume ? session : undefined,
				sessionId: resume ? undefined : session,
				tools: ['Bash'],
				allowedTools: ['Bash'],
				settingSources: [],
			},
		})
		try {
			for await (const event of conversation) {
				if ('session_id' in event && event.session_id !== session) throw new Error('Unexpected SDK session ID')
				if (event.type !== 'result') continue
				if (event.subtype !== 'success' || event.is_error)
					throw new Error('Claude SDK turn failed: ' + event.subtype)
				return Response.json({ thread: event.session_id })
			}
			throw new Error('Claude SDK closed before returning a result')
		} catch (error) {
			return new Response(String(error), { status: 502 })
		} finally {
			request.signal.removeEventListener('abort', cancel)
			conversation.close()
		}
	},
})
