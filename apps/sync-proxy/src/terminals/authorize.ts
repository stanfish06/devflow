import { sessions } from '@devflow/db/tables/sessions'
import { and, eq } from 'drizzle-orm'

import type { DaemonTokenClaims } from '../auth/daemon-token-core'
import { type DbClient, getEffectiveTaskPermission, hostIsOwnedBy } from '../lib/queries'

/** The identity a user JWT carries, as far as the terminal relay cares. */
export interface TerminalUser {
	readonly userId: string
	readonly organizationId: string
}

export interface TerminalRequest {
	/** The JWT the client offered, or null when it offered none. */
	readonly token: string | null
	readonly taskId: string
	readonly sessionId: string
}

export type TerminalAuthorization =
	| { readonly ok: true; readonly userId: string; readonly hostId: string }
	| { readonly ok: false; readonly status: 401 | 403 | 404 }

export interface TerminalAuthorizer {
	/** Who may open a task's terminal: a caller who can edit the task and owns the host its session runs on. */
	authorizeTerminal(request: TerminalRequest): Promise<TerminalAuthorization>
	/** The daemon behind an `x-daemon-authorization` header, or null. */
	authorizeDaemon(header: string | undefined): Promise<DaemonTokenClaims | null>
}

export interface TerminalAuthorizerDeps {
	readonly db: DbClient
	readonly validateJWT: (token: string) => Promise<TerminalUser | null>
	readonly validateDaemonToken: (token: string) => Promise<DaemonTokenClaims | null>
}

export function createTerminalAuthorizer(deps: TerminalAuthorizerDeps): TerminalAuthorizer {
	return {
		async authorizeTerminal({ token, taskId, sessionId }) {
			const user = token ? await deps.validateJWT(token) : null
			if (!user) return { ok: false, status: 401 }
			// Tasks have no host column: the host is the one the selected session runs on.
			const [session] = await deps.db
				.select({ taskId: sessions.task_id, hostId: sessions.host_id })
				.from(sessions)
				.where(and(eq(sessions.id, sessionId), eq(sessions.organization_id, user.organizationId)))
				.limit(1)
			if (!session || session.taskId !== taskId) return { ok: false, status: 404 }
			const permission = await getEffectiveTaskPermission(deps.db, taskId, user.userId, user.organizationId)
			if (permission !== 'edit') return { ok: false, status: 403 }
			// A terminal never gives anyone more access than SSH to that host would.
			if (!(await hostIsOwnedBy(deps.db, session.hostId, user.userId, user.organizationId)))
				return { ok: false, status: 403 }
			return { ok: true, userId: user.userId, hostId: session.hostId }
		},
		async authorizeDaemon(header) {
			if (!header) return null
			return deps.validateDaemonToken(header).catch(() => null)
		},
	}
}
