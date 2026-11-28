import { useMemo, useSyncExternalStore } from 'react'

/**
 * Per-task terminal UI state that outlives the task page: whether the pane is open (kept in
 * localStorage, so a reload or a task switch comes back to it), and whether its shell is running
 * (in memory, for the navigation's Terminal row).
 */

/** What the navigation's Terminal row says about the shell. */
export type TaskTerminalStatus = 'running' | 'exited'

const openKey = (taskId: string) => `hl-min-task-term:${taskId}`

const listeners = new Set<() => void>()
/** Open state for when the browser blocks storage: it still holds for this visit. */
const openFallback = new Map<string, boolean>()
const statuses = new Map<string, TaskTerminalStatus>()

function subscribe(listener: () => void) {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

function emit() {
	for (const listener of [...listeners]) listener()
}

/** Whether the task's terminal pane was left open. */
export function taskTerminalOpen(taskId: string): boolean {
	try {
		return localStorage.getItem(openKey(taskId)) === 'open'
	} catch {
		return openFallback.get(taskId) ?? false
	}
}

export function setTaskTerminalOpen(taskId: string, open: boolean) {
	if (taskTerminalOpen(taskId) === open) return
	openFallback.set(taskId, open)
	try {
		// Closed is the default, so only an open pane takes a key.
		if (open) localStorage.setItem(openKey(taskId), 'open')
		else localStorage.removeItem(openKey(taskId))
	} catch {
		// The fallback holds it for this visit.
	}
	emit()
}

/** The task's terminal pane: whether it's open, and how to open, close or toggle it. */
export function useTaskTerminal(taskId: string) {
	const open = useSyncExternalStore(subscribe, () => taskTerminalOpen(taskId))
	return useMemo(
		() => ({
			open,
			setOpen: (next: boolean) => setTaskTerminalOpen(taskId, next),
			toggle: () => setTaskTerminalOpen(taskId, !taskTerminalOpen(taskId)),
		}),
		[open, taskId],
	)
}

/** Null forgets the status: the pane isn't connected, so there's nothing to say. */
export function setTaskTerminalStatus(taskId: string, status: TaskTerminalStatus | null) {
	if ((statuses.get(taskId) ?? null) === status) return
	if (status) statuses.set(taskId, status)
	else statuses.delete(taskId)
	emit()
}

/** The task's shell as the pane last saw it, or null before it connects. */
export function useTaskTerminalStatus(taskId: string): TaskTerminalStatus | null {
	return useSyncExternalStore(subscribe, () => statuses.get(taskId) ?? null)
}
