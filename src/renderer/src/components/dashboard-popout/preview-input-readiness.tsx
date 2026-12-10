import {
  isTerminalInputTooLarge,
  TERMINAL_INPUT_CHUNK_MAX_BYTES
} from '../../../../shared/terminal/input/terminal-input'
import type { PreviewPasteNotice } from './preview-terminal-paste'
import type { TerminalPreviewConnectResult } from '../../../../shared/terminal/replay/terminal-preview'

export type PreviewInputState = 'syncing' | 'unavailable' | null

/** Keep local preview input tied to the one snapshot/replay that xterm has actually applied. */
export function createPreviewInputReadiness(
  preview: Pick<typeof window.api.terminalPreview, 'input' | 'painted'>,
  ptyId: string,
  report: (state: PreviewInputState) => void,
  reportPaste: (notice: PreviewPasteNotice) => void
) {
  let boundPaint: TerminalPreviewConnectResult['localPaint']
  let ready: string | undefined
  let revision = 0
  let disposed = false
  let earlyResync: string | undefined
  let refreshedFirstPaint = false
  const captureInput = (): (() => boolean) | null => {
    if (!boundPaint) {
      // Remote previews use their existing transport and do not participate in local IPC paint.
      return () => true
    }
    const captured = ready
    return captured === undefined ? null : () => !disposed && ready === captured
  }

  return {
    get generation() {
      return boundPaint?.generation
    },
    get pasteMaxBytes() {
      return boundPaint?.pasteMaxBytes
    },
    replaceGeneration(next: TerminalPreviewConnectResult['localPaint']): void {
      boundPaint = next
      if (!boundPaint) {
        report(null)
      }
    },
    pause(): number {
      ready = undefined
      if (preview.painted) {
        report('syncing')
      }
      return ++revision
    },
    resetFirstPaintRefresh(): void {
      refreshedFirstPaint = false
    },
    noteEarlyResync(generation?: string): void {
      // A replacement can be invalidated before its connect reply reaches the renderer.
      earlyResync = generation
    },
    needsResync(connection: TerminalPreviewConnectResult): boolean {
      const overtaken =
        earlyResync !== undefined && earlyResync === connection.localPaint?.generation
      earlyResync = undefined
      return overtaken || connection.resyncRequired === true
    },
    captureInput,
    send(data: string): boolean | Promise<boolean> {
      if (disposed || !captureInput()) {
        return false
      }
      // xterm (or the forced/input-record paste path) already framed and normalized these
      // exact bytes. A raw clipboard-size estimate can undercount wrappers or overcount CRLF.
      if (
        boundPaint?.pasteMaxBytes === TERMINAL_INPUT_CHUNK_MAX_BYTES &&
        isTerminalInputTooLarge(data, boundPaint.pasteMaxBytes)
      ) {
        reportPaste('too-large')
        return false
      }
      return preview.input(ptyId, data, ready)
    },
    afterReplay(
      localPaint: NonNullable<TerminalPreviewConnectResult['localPaint']>,
      attempt: number,
      afterWrite: (complete: () => void) => void,
      refresh: () => void
    ): void {
      const painted = preview.painted
      if (!localPaint.canAcknowledge || !painted) {
        report('unavailable')
        return
      }
      afterWrite(() => {
        if (disposed || revision !== attempt) {
          return
        }
        void painted(ptyId, localPaint.generation)
          .catch(() => false)
          .then((accepted) => {
            if (!disposed && revision === attempt) {
              if (accepted === 'refresh' && !refreshedFirstPaint) {
                // One capture after a raced write; repeated activity gets the visible fallback.
                refreshedFirstPaint = true
                refresh()
                return
              }
              ready = accepted === true ? localPaint.generation : undefined
              report(accepted === true ? null : 'unavailable')
            }
          })
      })
    },
    dispose(): void {
      disposed = true
    }
  }
}

export function PreviewInputStatus({
  inputState,
  pasteNotice
}: {
  inputState: PreviewInputState
  pasteNotice: PreviewPasteNotice
}): React.JSX.Element | null {
  const message =
    inputState === 'syncing'
      ? 'Input paused while the terminal syncs.'
      : inputState === 'unavailable'
        ? 'Preview input unavailable. Use the main terminal.'
        : pasteNotice === 'too-large'
          ? 'Paste is too large for this preview. Use the main terminal.'
          : pasteNotice === 'interrupted'
            ? 'Paste interrupted. Check the terminal before retrying.'
            : null
  return message ? (
    <div
      role="status"
      className="pointer-events-none absolute right-2 top-2 z-10 rounded bg-background/90 px-2 py-1 text-[11px] text-muted-foreground"
    >
      {message}
    </div>
  ) : null
}
