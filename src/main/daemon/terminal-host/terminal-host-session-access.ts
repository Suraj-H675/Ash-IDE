import { SessionNotFoundError } from '../protocol/daemon-errors'
import type { Session } from '../sessions/session'
import { writeSessionInput } from '../sessions/session-input-path'
import type { DesktopInputWrite } from '../protocol/daemon-rpc-contract'

/** Check and mutate the same live physical session synchronously; never write by ID again. */
export function writeAttachedTerminalInput(
  sessions: ReadonlyMap<string, Session>,
  input: DesktopInputWrite,
  token: symbol
): boolean {
  const session = sessions.get(input.sessionId)
  if (
    !session?.isAlive ||
    session.isTerminating ||
    session.incarnationId !== input.incarnationId ||
    !session.hasViewerToken(token)
  ) {
    return false
  }
  writeSessionInput(session, input.data)
  return true
}

export function getAliveTerminalHostSession(
  sessions: ReadonlyMap<string, Session>,
  sessionId: string
): Session {
  const session = sessions.get(sessionId)
  if (!session || !session.isAlive) {
    throw new SessionNotFoundError(sessionId)
  }
  return session
}

export function getInspectableTerminalHostSession(
  sessions: ReadonlyMap<string, Session>,
  retired: ReadonlyMap<string, { incarnationId: string; expiresAt: number }>,
  sessionId: string,
  expectedIncarnationId?: string
): Session | null {
  const session = sessions.get(sessionId)
  if (
    (!session || !session.isAlive) &&
    !(
      (retired.get(sessionId)?.expiresAt ?? 0) > Date.now() &&
      expectedIncarnationId === retired.get(sessionId)?.incarnationId
    )
  ) {
    throw new SessionNotFoundError(sessionId)
  }
  return session ?? null
}
