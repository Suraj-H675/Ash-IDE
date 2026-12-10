export type TerminalPreviewSnapshot = {
  data: string
  cols: number
  rows: number
  seq?: number
  scrollbackAnsi?: string
  pendingEscapeTailAnsi?: string
  /** Flags proven at this seq boundary; absent stays unproven, so Preview commits raw text instead of guessing zero. */
  kittyKeyboardFlags?: number
}

/** Live post-snapshot suffixes advance Kitty stacks; replayed one-time pushes must apply idempotently. */
export type TerminalPreviewReplayChunk = {
  data: string
  mode: 'live' | 'replay'
}

export type TerminalPreviewConnectResult = {
  snapshot: TerminalPreviewSnapshot | null
  /** Live bytes captured while the snapshot was being serialized. */
  replay: TerminalPreviewReplayChunk[]
  /** Snapshot acquisition overflowed twice; refresh without blanking the existing view. */
  resyncRequired?: boolean
  /** Local IPC only: a replacement document/stream never inherits the previous readiness. */
  localPaint?: { generation: string; canAcknowledge: boolean; pasteMaxBytes: number }
}

/** Local first-paint verdict; a raced output boundary may request one fresh capture. */
export type TerminalPreviewPaintResult = boolean | 'refresh'

export type TerminalPreviewDataPayload = { generation?: string } & (
  | { type: 'data'; ptyId: string; data: string; bytes: number }
  | { type: 'resync'; ptyId: string }
  | { type: 'input-paused'; ptyId: string }
)
