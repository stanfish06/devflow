/**
 * Deletes a task's browser profile once the task is archived: as the change syncs, and on a
 * periodic check of the profiles on disk, which also catches tasks archived while the daemon was
 * down. Like the task VMs (watchTaskVms), a task missing from the daemon's collection is not taken
 * as deleted: tasks sync on demand, so absence also means "not loaded", and a profile holds logins
 * the user would have to recreate.
 */
import logger from '@/logger'

/** The daemon collection the watcher reads. */
export interface TaskBrowserSources {
	readonly tasks: {
		get(id: string): { readonly archived: boolean } | undefined
		subscribeChanges(
			callback: (
				changes: ReadonlyArray<{ readonly value: { readonly id: string; readonly archived: boolean } }>,
			) => void,
			options: { includeInitialState: boolean },
		): { unsubscribe(): void }
	}
}

export interface TaskBrowserStore {
	/** Stops the task's browser and deletes its profile and state. */
	purge(taskId: string): Promise<void>
	/** The tasks that have a browser profile on this host. */
	storedTaskIds(): Promise<ReadonlyArray<string>>
}

/** Starts watching; the returned function stops it. */
export function watchTaskBrowsers(
	sources: TaskBrowserSources,
	store: TaskBrowserStore,
	checkEveryMs = 10 * 60_000,
): () => void {
	const purging = new Set<string>()
	const purge = (taskId: string) => {
		if (purging.has(taskId)) return
		purging.add(taskId)
		void store
			.purge(taskId)
			.catch((error: unknown) => logger.error({ taskId, error }, 'Could not delete the task browser profile'))
			.finally(() => purging.delete(taskId))
	}
	const archived = (taskId: string) => sources.tasks.get(taskId)?.archived === true
	const check = () =>
		store
			.storedTaskIds()
			.then((taskIds) => {
				for (const taskId of taskIds) if (archived(taskId)) purge(taskId)
			})
			.catch((error: unknown) => logger.debug({ error }, 'Could not list the task browser profiles'))

	const subscription = sources.tasks.subscribeChanges(
		(changes) => {
			for (const { value } of changes) if (value.archived) purge(value.id)
		},
		{ includeInitialState: false },
	)
	void check()
	const timer = setInterval(() => void check(), checkEveryMs)
	timer.unref?.()
	return () => {
		clearInterval(timer)
		subscription.unsubscribe()
	}
}
