/** Prepended by the API to a board worker's journal-backed continuation. */
export const WORKER_RECOVERY_PREFIX = '[DevFlow worker recovery]\n'

export function isWorkerRecovery(
	session: { id: string; prompt?: string | null },
	task: { worker_session_id?: string | null } | undefined,
) {
	return task?.worker_session_id === session.id && session.prompt?.startsWith(WORKER_RECOVERY_PREFIX) === true
}
