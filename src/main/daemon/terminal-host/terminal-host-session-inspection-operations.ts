import type { Session } from '../sessions/session'
import type { TakePendingOutputResult } from '../protocol/daemon-rpc-contract'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'

export async function confirmTerminalHostForegroundProcess(
  session: Session | undefined,
  currentSession?: () => Session | undefined
): Promise<string | null> {
  if (!session || !session.isAlive) {
    return null
  }
  const result = await session.confirmForegroundProcess()
  return session.isAlive && (!currentSession || currentSession() === session) ? result : null
}

export async function confirmTerminalHostShellForeground(
  session: Session | undefined,
  currentSession: () => Session | undefined
): Promise<boolean> {
  if (session?.isAlive !== true) {
    return false
  }
  const confirmed = await session.confirmShellForeground()
  return confirmed && currentSession() === session && session.isAlive
}

export function getTerminalHostSnapshot(
  session: Session | undefined,
  opts: { scrollbackRows?: number }
): TerminalSnapshot | null {
  if (!session || !session.isAlive) {
    return null
  }
  return session.getSnapshot(opts)
}

export async function getSettledTerminalHostSnapshot(
  currentSession: () => Session | undefined,
  opts: { scrollbackRows?: number },
  fence?: { expectedIncarnationId: string }
): Promise<{ incarnationId: string; snapshot: TerminalSnapshot } | null> {
  const source = currentSession()
  if (!source || !source.incarnationId) {
    return null
  }
  const incarnationId = source.incarnationId
  // Even a failed history seed can leave a partial import in the live emulator.
  if (
    fence &&
    (fence.expectedIncarnationId !== incarnationId || source.historySeeded !== undefined)
  ) {
    return null
  }
  const stillCurrent = () =>
    source.isAlive &&
    (!fence || !source.isTerminating) &&
    currentSession() === source &&
    source.incarnationId === incarnationId
  if (!stillCurrent()) {
    return null
  }
  await source.settleShellOwnershipConfirmation()
  if (!stillCurrent()) {
    return null
  }
  // The serializer's ingress barrier can synchronously release output to user callbacks.
  const snapshot = source.getSnapshot(opts)
  return snapshot && stillCurrent() ? { incarnationId, snapshot } : null
}

export function getTerminalHostPartialEscapeTail(session: Session | undefined): string {
  if (!session || !session.isAlive) {
    return ''
  }
  return session.getPartialEscapeTailAnsi()
}

export function getTerminalHostAppliedSize(
  session: Session | undefined
): { cols: number; rows: number } | null {
  if (!session || !session.isAlive) {
    return null
  }
  return session.getAppliedSize()
}

export function takeTerminalHostPendingOutput(
  session: Session | undefined,
  includeSnapshot: boolean,
  opts: { teardownSnapshot?: boolean }
): TakePendingOutputResult | null {
  if (!session || !session.isAlive) {
    return null
  }
  return session.takePendingOutput(includeSnapshot, opts)
}
