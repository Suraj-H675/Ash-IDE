import type { Socket } from 'node:net'
import { performance } from 'node:perf_hooks'
import { recordDaemonStreamBacklogEvent } from '../transport/stream/daemon-stream-backlog-probe'
import type { TerminalHost } from '../terminal-host/terminal-host'
import { isPtyIncarnationId } from '../../../shared/terminal/pty/lifecycle/pty-incarnation'
import type { TerminalCompanionFrame } from '../../../shared/terminal/replay/terminal-keyboard-companion'
import type { BoundTerminalMirrorScreen } from '../../../shared/terminal/replay/terminal-mirror'
import type { DaemonSessionAttachments } from './daemon-session-attachments'

const MAX_SCREEN_BYTES = 512 * 1024

export function isBoundedCompanionFrame(frame: TerminalCompanionFrame): boolean {
  return (
    Number.isSafeInteger(frame.sequence) &&
    frame.sequence >= 0 &&
    Number.isSafeInteger(frame.cols) &&
    Number.isSafeInteger(frame.rows) &&
    frame.cols > 0 &&
    frame.rows > 0 &&
    frame.cols * frame.rows <= 100_000 &&
    Buffer.byteLength(frame.data, 'utf8') <= MAX_SCREEN_BYTES
  )
}

/** Read only through the original attachment. No fallback to unbound snapshots or durable history. */
export async function getAttachedLiveScreen(
  attachments: Pick<DaemonSessionAttachments, 'boundSnapshotReader'>,
  payload: { sessionId: string; incarnationId: string; attachmentId?: string },
  socket?: Socket
): Promise<{ frame: BoundTerminalMirrorScreen | null; supportsCursorPositionReport?: true }> {
  if (
    !socket ||
    typeof payload?.sessionId !== 'string' ||
    !isPtyIncarnationId(payload.incarnationId)
  ) {
    return { frame: null }
  }
  const reader = attachments.boundSnapshotReader(payload.sessionId, payload.incarnationId, socket)
  if (
    !reader ||
    (payload.attachmentId !== undefined && payload.attachmentId !== reader.attachmentId)
  ) {
    return { frame: null }
  }
  const result = await reader.read({ scrollbackRows: 0 })
  if (!result || result.incarnationId !== payload.incarnationId || !reader.isCurrent()) {
    return { frame: null }
  }
  const { cols, rows, rehydrateSequences, snapshotAnsi } = result.snapshot
  const data = rehydrateSequences + snapshotAnsi
  if (
    !Number.isSafeInteger(cols) ||
    !Number.isSafeInteger(rows) ||
    cols < 1 ||
    rows < 1 ||
    cols * rows > 100_000 ||
    Buffer.byteLength(data, 'utf8') > MAX_SCREEN_BYTES
  ) {
    return { frame: null }
  }
  return {
    frame: { attachmentId: reader.attachmentId, screen: { data, cols, rows } },
    ...(payload.attachmentId === undefined ? { supportsCursorPositionReport: true } : {})
  }
}

export async function getSettledScreenSnapshot(
  host: TerminalHost,
  { sessionId, scrollbackRows: requestedRows }: { sessionId: string; scrollbackRows?: number }
): Promise<unknown> {
  const startedAt = performance.now()
  const scrollbackRows =
    typeof requestedRows === 'number' && Number.isFinite(requestedRows)
      ? Math.max(0, Math.min(50_000, Math.floor(requestedRows)))
      : undefined
  const snapshot = await host.getSettledSnapshot(sessionId, { scrollbackRows })
  const snapshotMs = performance.now() - startedAt
  if (snapshotMs >= 25) {
    recordDaemonStreamBacklogEvent('slowGetSnapshot', {
      sessionIdSuffix: sessionId.slice(-10),
      snapshotMs: Math.round(snapshotMs)
    })
  }
  return { snapshot }
}
