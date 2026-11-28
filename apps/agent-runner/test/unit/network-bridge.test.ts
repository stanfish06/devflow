import { connect, createServer, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

import { Effect, Exit } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { makeNetworkBridge, type NetworkBridgeDependencies } from '@/browser/network-bridge'
import type { SessionSandbox } from '@/devflow/agent-sandbox'
import { DockerDialError } from '@/devflow/docker-sandbox'
import { SHARED_VM, taskVmName, VmNotRunningError } from '@/devflow/vm-sandbox'

const TASK_ID = '019b049c-950d-7baa-b9a8-b9364599319b'

let echo: Server
let echoPort: number

beforeAll(async () => {
	echo = createServer((socket) => socket.pipe(socket))
	await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
	echoPort = (echo.address() as AddressInfo).port
})
afterAll(() => new Promise<void>((resolve) => echo.close(() => resolve())))

const toEcho = () =>
	new Promise<Duplex>((resolve, reject) => {
		const socket = connect(echoPort, '127.0.0.1')
		socket.once('connect', () => resolve(socket))
		socket.once('error', reject)
	})

function deps(overrides: Partial<NetworkBridgeDependencies> = {}) {
	return {
		socksForward: vi.fn(async (_vm: string) => 41080),
		liveAgentContainer: vi.fn(async (_taskId: string): Promise<string | null> => 'container-a'),
		execDial: vi.fn((_container: string, _host: string, _port: number) => toEcho()),
		...overrides,
	}
}

const forTask = (dependencies: NetworkBridgeDependencies, sandbox: SessionSandbox) =>
	Effect.runPromiseExit(makeNetworkBridge(dependencies).forTask({ id: TASK_ID, sandbox }))

const opened = async (dependencies: NetworkBridgeDependencies, sandbox: SessionSandbox) => {
	const exit = await forTask(dependencies, sandbox)
	if (!Exit.isSuccess(exit) || exit.value === null) throw new Error(`no bridge: ${String(exit)}`)
	return exit.value
}

const failure = async (dependencies: NetworkBridgeDependencies, sandbox: SessionSandbox) => {
	const exit = await forTask(dependencies, sandbox)
	if (!Exit.isFailure(exit)) throw new Error('the bridge opened')
	const error = exit.cause.reasons.find((reason) => reason._tag === 'Fail')
	if (!error || error._tag !== 'Fail') throw new Error(`no failure: ${String(exit.cause)}`)
	return error.error
}

/** SOCKS5 CONNECT through `proxyPort`; resolves to the reply code and the open socket. */
async function socksConnect(proxyPort: number, host: string, port: number) {
	const socket = connect(proxyPort, '127.0.0.1')
	let received = Buffer.alloc(0)
	const waiting: Array<() => void> = []
	socket.on('data', (chunk: Buffer) => {
		received = Buffer.concat([received, chunk])
		for (const wake of waiting.splice(0)) wake()
	})
	const take = async (size: number) => {
		while (received.length < size) await new Promise<void>((resolve) => waiting.push(resolve))
		const bytes = received.subarray(0, size)
		received = received.subarray(size)
		return bytes
	}
	await new Promise((resolve, reject) => {
		socket.once('connect', resolve)
		socket.once('error', reject)
	})
	socket.write(Buffer.from([0x05, 0x01, 0x00]))
	await take(2)
	socket.write(Buffer.from([0x05, 0x01, 0x00, 0x03, host.length, ...Buffer.from(host), port >> 8, port & 0xff]))
	const reply = (await take(10))[1]
	return { reply, socket: socket as Socket, take }
}

const proxyPort = (server: string) => Number(new URL(server).port)

describe('NetworkBridge', () => {
	it('connects a host task directly', async () => {
		const dependencies = deps()
		const exit = await forTask(dependencies, 'none')
		expect(exit).toEqual(Exit.succeed(null))
		expect(dependencies.socksForward).not.toHaveBeenCalled()
		expect(dependencies.liveAgentContainer).not.toHaveBeenCalled()
	})

	it.each([
		['vm-shared', SHARED_VM],
		['vm-task', taskVmName(TASK_ID)],
	] as const)('sends a %s task through the SOCKS proxy of %s, loopback included', async (sandbox, vm) => {
		const dependencies = deps()
		const bridge = await opened(dependencies, sandbox)
		expect(dependencies.socksForward).toHaveBeenCalledWith(vm)
		expect(bridge.proxy).toEqual({ server: 'socks5://127.0.0.1:41080', bypass: '<-loopback>' })
		await bridge.close()
	})

	it("tells the agent to start first when the task's VM is not running", async () => {
		const notRunning = deps({ socksForward: vi.fn(async (vm: string) => Promise.reject(new VmNotRunningError(vm))) })
		const error = await failure(notRunning, 'vm-task')
		expect(error._tag).toBe('BrowserSandboxUnavailableError')
		expect(error.message).toBe(
			`The task's VM (${taskVmName(TASK_ID)}) is not running, so the browser cannot reach its localhost. Start the agent in this task first.`,
		)

		const sshFailed = deps({ socksForward: vi.fn(async () => Promise.reject(new Error('ssh exited (255)'))) })
		expect((await failure(sshFailed, 'vm-shared')).message).toBe(
			`Could not open a connection into the VM ${SHARED_VM}: ssh exited (255)`,
		)
	})

	it('refuses a Docker task without a running agent container', async () => {
		const dependencies = deps({ liveAgentContainer: vi.fn(async () => null) })
		const error = await failure(dependencies, 'docker')
		expect(error.message).toBe('Start the agent in this task first; the Docker sandbox has no running container.')
		expect(dependencies.liveAgentContainer).toHaveBeenCalledWith(TASK_ID)
	})

	it("serves a Docker task's SOCKS proxy by dialing inside its agent container", async () => {
		const dependencies = deps()
		const bridge = await opened(dependencies, 'docker')
		expect(bridge.proxy.bypass).toBe('<-loopback>')
		const { reply, socket, take } = await socksConnect(proxyPort(bridge.proxy.server), 'localhost', 5173)
		expect(reply).toBe(0x00)
		expect(dependencies.execDial).toHaveBeenCalledWith('container-a', 'localhost', 5173)
		socket.write('ping')
		expect((await take(4)).toString()).toBe('ping')
		socket.destroy()

		await bridge.close()
		await expect(socksConnect(proxyPort(bridge.proxy.server), 'localhost', 5173)).rejects.toThrow()
	})

	it("reports a refused port inside the container as refused, and finds the agent's next container", async () => {
		const execDial = vi.fn(async (container: string, _host: string, port: number): Promise<Duplex> => {
			if (container === 'container-a') throw new DockerDialError('No such container: container-a', 'EDOCKEREXEC')
			if (port === 9999) throw new DockerDialError('refused', 'ECONNREFUSED')
			return toEcho()
		})
		const liveAgentContainer = vi.fn(async (): Promise<string | null> => 'container-a')
		const dependencies = deps({ execDial, liveAgentContainer })
		const bridge = await opened(dependencies, 'docker')

		// The first container ended with its Claude Code process; a new session runs container-b.
		liveAgentContainer.mockResolvedValue('container-b')
		const next = await socksConnect(proxyPort(bridge.proxy.server), 'localhost', 5173)
		expect(next.reply).toBe(0x00)
		expect(execDial.mock.calls.map(([container]) => container)).toEqual(['container-a', 'container-b'])
		next.socket.destroy()

		const refused = await socksConnect(proxyPort(bridge.proxy.server), 'localhost', 9999)
		expect(refused.reply).toBe(0x05)
		refused.socket.destroy()

		// Every agent container is gone: host unreachable.
		liveAgentContainer.mockResolvedValue(null)
		execDial.mockRejectedValue(new DockerDialError('No such container: container-b', 'EDOCKEREXEC'))
		const gone = await socksConnect(proxyPort(bridge.proxy.server), 'localhost', 5173)
		expect(gone.reply).toBe(0x04)
		gone.socket.destroy()
		await bridge.close()
	})
})
