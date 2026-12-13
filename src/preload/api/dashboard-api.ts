import type { DashboardRevealAgentArgs, DashboardSnapshot } from '../../shared/dashboard-snapshot'
import type {
  TerminalPreviewConnectResult,
  TerminalPreviewDataPayload,
  TerminalPreviewPaintResult
} from '../../shared/terminal/replay/terminal-preview'

export type DashboardApi = {
  openPopout: () => Promise<void>
  publishSnapshot: (snapshot: DashboardSnapshot, streamId: number) => Promise<void>
  getPopoutStreamId: () => Promise<number | null>
  onPopoutStreamChanged: (callback: (streamId: number | null) => void) => () => void
  onSnapshotRequested: (callback: () => void) => () => void
  onRevealAgent: (callback: (args: DashboardRevealAgentArgs) => void) => () => void
  /** `explicit` only for a click on the card; watching an open dialog is a view. */
  onAckAgent: (callback: (paneKey: string, intent: 'view' | 'explicit') => void) => () => void
  requestSnapshot: () => Promise<void>
  onSnapshot: (callback: (snapshot: DashboardSnapshot) => void) => () => void
  revealAgent: (args: DashboardRevealAgentArgs) => Promise<void>
  ackAgent: (paneKey: string, intent: 'view' | 'explicit') => Promise<void>
}

export type TerminalPreviewApi = {
  connect: (
    ptyId: string,
    opts?: { scrollbackRows?: number; previousGeneration?: string }
  ) => Promise<TerminalPreviewConnectResult>
  input: (ptyId: string, data: string, generation?: string) => Promise<boolean>
  /** Local IPC only; used after xterm completes the exact generation's snapshot and replay. */
  painted?: (ptyId: string, generation: string) => Promise<TerminalPreviewPaintResult>
  /** Claims the PTY grid; returns the size actually in effect. */
  fit: (ptyId: string, cols: number, rows: number) => Promise<{ cols: number; rows: number } | null>
  ack: (ptyId: string, bytes: number, generation?: string) => Promise<void>
  unsubscribe: (ptyId: string) => Promise<void>
  onData: (callback: (payload: TerminalPreviewDataPayload) => void) => () => void
}
