import type {
  BoundTerminalMirrorScreen,
  TerminalMirrorEvent
} from '../../shared/terminal/replay/terminal-mirror'

export const TERMINAL_MIRROR_SAMPLE_INTERVAL_MS = 125
export const TERMINAL_MIRROR_PAINT_TIMEOUT_MS = 10_000

/** One pending paint, one read in flight. Output events wake the view but never supply its bytes. */
export class TerminalMirrorFeed {
  private dirty = false
  private reading = false
  private closed = false
  private awaitingPaint: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private paintTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly source: {
      isCurrent(): boolean
      read(attachmentId: string): Promise<BoundTerminalMirrorScreen | null>
    },
    private readonly attachmentId: string,
    private readonly send: (event: TerminalMirrorEvent) => void,
    private readonly nextFrameId: () => number,
    private readonly release: () => void
  ) {}

  invalidate(): void {
    if (this.closed) {
      return
    }
    this.dirty = true
    if (!this.timer && !this.reading && this.awaitingPaint === null) {
      this.timer = setTimeout(() => {
        this.timer = null
        void this.sample()
      }, TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    }
  }

  painted(id: number): void {
    if (this.closed || this.awaitingPaint !== id) {
      return
    }
    this.awaitingPaint = null
    this.clearPaintTimer()
    if (this.dirty) {
      this.invalidate()
    }
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.awaitingPaint = null
    this.clearPaintTimer()
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.release()
  }

  unavailable(): void {
    if (!this.closed) {
      this.close()
      this.send({ type: 'unavailable' })
    }
  }

  private clearPaintTimer(): void {
    if (this.paintTimer !== null) {
      clearTimeout(this.paintTimer)
      this.paintTimer = null
    }
  }

  private async sample(): Promise<void> {
    if (!this.source.isCurrent()) {
      this.unavailable()
      return
    }
    this.dirty = false
    this.reading = true
    let frame: BoundTerminalMirrorScreen | null
    try {
      frame = await this.source.read(this.attachmentId)
    } catch {
      frame = null
    } finally {
      this.reading = false
    }
    if (this.closed) {
      return
    }
    if (!this.source.isCurrent() || frame?.attachmentId !== this.attachmentId) {
      this.unavailable()
      return
    }
    const id = this.nextFrameId()
    this.awaitingPaint = id
    // A stuck viewer must not keep a stale feed that repeat Open would keep focusing.
    this.paintTimer = setTimeout(() => {
      if (this.awaitingPaint === id) {
        this.unavailable()
      }
    }, TERMINAL_MIRROR_PAINT_TIMEOUT_MS)
    this.send({ type: 'screen', id, screen: frame.screen })
  }
}
