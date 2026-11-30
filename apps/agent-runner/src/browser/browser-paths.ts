/**
 * Where the task browser keeps its files. Everything lives under DEVFLOW_HOME:
 *
 *   browsers/                    Playwright-managed Chromium builds, shared by every task
 *   browser/<taskId>/profile/    the task's persistent Chromium profile (cookies, logins, storage)
 *   browser/<taskId>/state.json  the last URL and viewport, restored on the next start
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

// Task ids are UUIDs. Anything else would let a crafted id escape DEVFLOW_HOME/browser.
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export function devflowHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.DEVFLOW_HOME ?? join(homedir(), '.devflow')
}

export function browsersDir(home: string): string {
	return join(home, 'browsers')
}

export function taskBrowserDir(home: string, taskId: string): string {
	if (!TASK_ID_PATTERN.test(taskId)) throw new Error(`Invalid task id for a browser directory: ${taskId}`)
	return join(home, 'browser', taskId)
}

export function profileDir(home: string, taskId: string): string {
	return join(taskBrowserDir(home, taskId), 'profile')
}

export function stateFile(home: string, taskId: string): string {
	return join(taskBrowserDir(home, taskId), 'state.json')
}
