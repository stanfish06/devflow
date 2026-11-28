/**
 * How the task browser reaches the agent's `localhost`. Chromium runs on the daemon host; the agent
 * may run in a VM or a container, where `localhost` is somewhere else. Each sandbox mode gets a
 * SOCKS5 proxy whose connections are opened from inside that sandbox, so `http://localhost:5173`
 * in the browser is the agent's own dev server, with the same origin, cookies and websockets.
 *
 *   none       no proxy: the agent runs on the host
 *   vm-shared  ssh -D into devflow-shared, one per VM, shared by its tasks
 *   vm-task    ssh -D into the task's own VM
 *   docker     a SOCKS server in the daemon; each connection is a `docker exec` into the task's
 *              newest agent container
 */
import type { Duplex } from 'node:stream'

import { Effect } from 'effect'

import type { SessionSandbox } from '@/devflow/agent-sandbox'
import { DockerDialError, execDial, liveAgentContainer } from '@/devflow/docker-sandbox'
import { SHARED_VM, taskVmName, VmNotRunningError, vmManager } from '@/devflow/vm-sandbox'
import { BrowserSandboxUnavailableError } from '@/effects/services/browser/browser.errors'

import type { BrowserProxy } from './browser-launcher'
import { socksProxy } from './launch-args'
import { type SocksDial, startSocksServer } from './socks-server'

/** A running bridge into one task's sandbox. */
export interface BrowserBridge {
	readonly proxy: BrowserProxy
	/** Releases what the bridge holds; the shared VM proxies outlive it. */
	close(): Promise<void>
}

export interface NetworkBridge {
	/** The bridge for a task's browser: null to connect directly. */
	forTask(task: {
		readonly id: string
		readonly sandbox: SessionSandbox
	}): Effect.Effect<BrowserBridge | null, BrowserSandboxUnavailableError>
}

export interface NetworkBridgeDependencies {
	/** The port of a SOCKS proxy into the running VM `vmName`. */
	readonly socksForward: (vmName: string) => Promise<number>
	readonly liveAgentContainer: (taskId: string) => Promise<string | null>
	readonly execDial: (container: string, host: string, port: number) => Promise<Duplex>
}

const NO_CONTAINER = 'Start the agent in this task first; the Docker sandbox has no running container.'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Dials from the task's newest agent container, finding it again once the one it used is gone. */
function containerDial(taskId: string, first: string, deps: NetworkBridgeDependencies): SocksDial {
	let container: string | null = first
	return async (host, port) => {
		if (container !== null) {
			try {
				return await deps.execDial(container, host, port)
			} catch (error) {
				// A connection error inside a live container is the answer; a docker failure may mean
				// the container ended with its Claude Code process.
				if (!(error instanceof DockerDialError) || error.code !== 'EDOCKEREXEC') throw error
			}
		}
		container = await deps.liveAgentContainer(taskId).catch(() => null)
		if (container === null) throw new DockerDialError(NO_CONTAINER, 'EHOSTUNREACH')
		return deps.execDial(container, host, port)
	}
}

export function makeNetworkBridge(deps: NetworkBridgeDependencies): NetworkBridge {
	const vmBridge = (task: { readonly id: string; readonly sandbox: SessionSandbox }, vm: string) =>
		Effect.tryPromise({
			try: () => deps.socksForward(vm),
			catch: (error) =>
				new BrowserSandboxUnavailableError({
					taskId: task.id,
					sandbox: task.sandbox,
					reason:
						error instanceof VmNotRunningError
							? `The task's VM (${vm}) is not running, so the browser cannot reach its localhost. Start the agent in this task first.`
							: `Could not open a connection into the VM ${vm}: ${messageOf(error)}`,
				}),
		}).pipe(Effect.map((port): BrowserBridge => ({ proxy: socksProxy(port), close: async () => {} })))

	const dockerBridge = (task: { readonly id: string; readonly sandbox: SessionSandbox }) =>
		Effect.gen(function* () {
			const unavailable = (reason: string) =>
				new BrowserSandboxUnavailableError({ taskId: task.id, sandbox: task.sandbox, reason })
			const container = yield* Effect.tryPromise({
				try: () => deps.liveAgentContainer(task.id),
				catch: (error) => unavailable(`Could not ask Docker for this task's agent container: ${messageOf(error)}`),
			})
			if (container === null) return yield* Effect.fail(unavailable(NO_CONTAINER))
			const server = yield* Effect.tryPromise({
				try: () => startSocksServer(containerDial(task.id, container, deps)),
				catch: (error) => unavailable(`Could not start the browser's proxy: ${messageOf(error)}`),
			})
			return { proxy: socksProxy(server.port), close: () => server.close() } satisfies BrowserBridge
		})

	return {
		forTask: (task) => {
			switch (task.sandbox) {
				case 'none':
					return Effect.succeed(null)
				case 'vm-shared':
					return vmBridge(task, SHARED_VM)
				case 'vm-task':
					return vmBridge(task, taskVmName(task.id))
				case 'docker':
					return dockerBridge(task)
			}
		},
	}
}

/** The daemon's bridges: its VM manager and the host's docker CLI. */
export const defaultNetworkBridge: NetworkBridge = makeNetworkBridge({
	socksForward: (vmName) => vmManager.socksForward(vmName),
	liveAgentContainer: (taskId) => liveAgentContainer(taskId),
	execDial: (container, host, port) => execDial(container, host, port),
})
