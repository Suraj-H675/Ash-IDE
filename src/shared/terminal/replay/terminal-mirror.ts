export type TerminalMirrorScreen = {
  data: string
  cols: number
  rows: number
}

/** Daemon/main only; never exposes the attachment to the mirror renderer. */
export type BoundTerminalMirrorScreen = {
  attachmentId: string
  screen: TerminalMirrorScreen
}

export type TerminalMirrorEvent =
  | { type: 'screen'; id: number; screen: TerminalMirrorScreen }
  | { type: 'unavailable' }

export type TerminalMirrorApi = {
  start(): Promise<boolean>
  painted(id: number): void
  onUpdate(callback: (event: TerminalMirrorEvent) => void): () => void
}
