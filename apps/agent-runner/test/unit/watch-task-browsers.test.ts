import { afterEach, describe, expect, it, vi } from 'vitest'

import { type TaskBrowserSources, watchTaskBrowsers } from '@/browser/watch-task-browsers'

type Change = { readonly value: { readonly id: string; readonly archived: boolean } }

function makeSources(rows: Record<string, boolean>) {
	let listener: ((changes: ReadonlyArray<Change>) => void) | null = null
	const unsubscribe = vi.fn()
	const sources: TaskBrowserSources = {
		tasks: {
			get: (id) => (id in rows ? { archived: rows[id] ?? false } : undefined),
			subscribeChanges: (callback) => {
				listener = callback
				return { unsubscribe }
			},
		},
	}
	return {
		sources,
		unsubscribe,
		change: (id: string, archived: boolean) => {
			rows[id] = archived
			listener?.([{ value: { id, archived } }])
		},
	}
}

function makeStore(stored: string[]) {
	const purged: string[] = []
	return {
		purged,
		store: {
			purge: vi.fn(async (taskId: string) => {
				purged.push(taskId)
			}),
			storedTaskIds: vi.fn(async () => stored),
		},
	}
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

let stop: (() => void) | undefined
afterEach(() => {
	stop?.()
	stop = undefined
	vi.useRealTimers()
})

describe('watchTaskBrowsers', () => {
	it("purges a task's browser once the task is archived", async () => {
		const { sources, change } = makeSources({ active: false })
		const { store, purged } = makeStore([])
		stop = watchTaskBrowsers(sources, store)
		change('active', false)
		await flush()
		expect(purged).toEqual([])
		change('active', true)
		await flush()
		expect(purged).toEqual(['active'])
	})

	it('purges profiles of tasks already archived at start, but not of tasks it has not loaded', async () => {
		const { sources } = makeSources({ archived: true, active: false })
		const { store, purged } = makeStore(['archived', 'active', 'not-loaded'])
		stop = watchTaskBrowsers(sources, store)
		await flush()
		expect(purged).toEqual(['archived'])
	})

	it('checks the profiles on disk again periodically, and stops when asked', async () => {
		vi.useFakeTimers()
		const rows: Record<string, boolean> = { later: false }
		const { sources, unsubscribe } = makeSources(rows)
		const { store, purged } = makeStore(['later'])
		stop = watchTaskBrowsers(sources, store, 1_000)
		await vi.advanceTimersByTimeAsync(0)
		expect(purged).toEqual([])
		// Archived while no change reached this watcher (the collection reloaded, say).
		rows.later = true
		await vi.advanceTimersByTimeAsync(1_000)
		expect(purged).toEqual(['later'])

		stop()
		stop = undefined
		expect(unsubscribe).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(5_000)
		expect(store.storedTaskIds).toHaveBeenCalledTimes(2)
	})

	it('does not purge a task twice while a purge runs, and survives a failed one', async () => {
		const { sources, change } = makeSources({ task: false })
		let finish: () => void = () => undefined
		const store = {
			purge: vi.fn(
				() =>
					new Promise<void>((resolve, reject) => {
						finish = () => reject(new Error('busy'))
						void resolve
					}),
			),
			storedTaskIds: vi.fn(async () => []),
		}
		stop = watchTaskBrowsers(sources, store)
		change('task', true)
		change('task', true)
		expect(store.purge).toHaveBeenCalledOnce()
		finish()
		await flush()
		change('task', true)
		expect(store.purge).toHaveBeenCalledTimes(2)
	})
})
