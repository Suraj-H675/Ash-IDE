import type { Session } from '../sessions/session'
import type { AttachedCompanionKey, TakePendingOutputResult } from '../protocol/daemon-rpc-contract'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'
import {
  COMPANION_KEY_MAX_AGE_MS,
  isCompanionKeyData
} from '../../../shared/terminal/replay/terminal-keyboard-companion'
import { writeSessionInput } from '../sessions/session-input-path'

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

export type SnapshotViewer = {
  readonly expectedIncarnationId: string
  readonly token: symbol
  readonly isCurrent: () => boolean
}

export function captureAttachedTerminalHostSnapshot(
  currentSession: () => Session | undefined,
  { expectedIncarnationId, token, isCurrent: connectionIsCurrent }: SnapshotViewer
) {
  const issued = currentSession()
  if (!issued || !expectedIncarnationId || issued.incarnationId !== expectedIncarnationId) {
    return null
  }
  // Pin the actual source without retaining its emulator after retirement.
  const source = new WeakRef(issued)
  const isCurrent = () => {
    // Failed history imports can also leave bytes in the live emulator.
    const s = currentSession()
    return Boolean(
      s &&
      s === source.deref() &&
      s.isAlive &&
      !s.isTerminating &&
      s.historySeeded === undefined &&
      s.incarnationId === expectedIncarnationId &&
      s.hasViewerToken(token) &&
      connectionIsCurrent()
    )
  }
  if (!isCurrent()) {
    return null
  }
  return {
    isCurrent,
    read: async (opts: { scrollbackRows?: number } = {}) => {
      const result = await getSettledTerminalHostSnapshot(currentSession, opts, isCurrent)
      return isCurrent() ? result : null
    },
    readCompanion: async () => {
      const session = source.deref()
      if (!session || !isCurrent()) {
        return null
      }
      const boundary = await session.captureCompanionBoundary()
      return boundary && isCurrent() ? session.projectCompanionFrame(boundary) : null
    },
    writeCompanionKey: async ({ data, frame, notAfterMs }: AttachedCompanionKey) => {
      const session = source.deref()
      const ageBudget = notAfterMs - Date.now()
      const expires = performance.now() + ageBudget
      if (
        !session ||
        !isCurrent() ||
        !isCompanionKeyData(data) ||
        !frame?.keyboard ||
        !Number.isSafeInteger(notAfterMs) ||
        ageBudget <= 0 ||
        ageBudget > COMPANION_KEY_MAX_AGE_MS
      ) {
        return false
      }
      const live = await session.captureCompanionBoundary()
      if (
        !live?.keyboard ||
        !Number.isSafeInteger(frame.sequence) ||
        frame.sequence < 0 ||
        live.sequence < frame.sequence ||
        live.cols !== frame.cols ||
        live.rows !== frame.rows ||
        live.keyboard.applicationCursor !== frame.keyboard.applicationCursor ||
        live.keyboard.applicationKeypad !== frame.keyboard.applicationKeypad ||
        !isCurrent() ||
        !session.isCurrentCompanionBoundary(live) ||
        Date.now() >= notAfterMs ||
        performance.now() >= expires
      ) {
        return false
      }
      // Ordinary echo can advance the cursor; a changed encoding/grid/grant can never take the key.
      writeSessionInput(session, data)
      return true
    },
    reportCursorPosition: (row: number, col: number): boolean => {
      const session = source.deref()
      const size = session?.getAppliedSize()
      if (
        !session ||
        !size ||
        !Number.isSafeInteger(size.rows) ||
        !Number.isSafeInteger(size.cols) ||
        size.cols < 1 ||
        !Number.isSafeInteger(row) ||
        !Number.isSafeInteger(col) ||
        row < 1 ||
        row > size.rows ||
        col < 1 ||
        // xterm's pending wrap is exactly one column past the right margin.
        col - 1 > size.cols ||
        !isCurrent()
      ) {
        return false
      }
      // No await or session-ID lookup between the original grant check and this physical Session write.
      writeSessionInput(session, `\x1b[${row};${col}R`)
      return true
    }
  }
}

export async function getSettledTerminalHostSnapshot(
  currentSession: () => Session | undefined,
  opts: { scrollbackRows?: number },
  viewerCurrent?: () => boolean
): Promise<{ incarnationId: string; snapshot: TerminalSnapshot } | null> {
  const source = currentSession()
  if (!source || !source.incarnationId) {
    return null
  }
  const incarnationId = source.incarnationId
  const stillCurrent = () =>
    source.isAlive &&
    (!viewerCurrent || viewerCurrent()) &&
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
