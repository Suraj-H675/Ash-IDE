import type { Terminal } from '@xterm/xterm'
import { getShortcutPlatform } from '@/lib/shortcut-platform'
import { executeTerminalPastePlan } from '@/components/terminal-pane/terminal-paste-executor'
import { planTerminalPasteWithYield } from '@/components/terminal-pane/terminal-paste-coordinator'
import { resolveTerminalPasteRuntime } from '@/components/terminal-pane/terminal-paste-runtime'
import { TERMINAL_PASTE_MAX_BYTES } from '@/components/terminal-pane/terminal-paste-limits'
import { pasteTerminalText } from '@/components/terminal-pane/terminal-bracketed-paste'
import { runTerminalPtyInputTransaction } from '@/components/terminal-pane/terminal-pty-input-transaction'
import { iterateTerminalPastePlanChunks } from '@/components/terminal-pane/terminal-paste-chunks'
import {
  getTerminalInputByteLength,
  TERMINAL_INPUT_CHUNK_MAX_BYTES
} from '../../../../shared/terminal/input/terminal-input'
import { yieldToEventLoop } from '../../../../shared/event-loop-yield'
import type { DashboardCardTerminalInput } from '../../../../shared/dashboard-snapshot'

export type PreviewTerminalPasteSource = 'keyboard' | 'app-menu' | 'right-click'
export type PreviewPasteNotice = 'too-large' | 'interrupted' | null

/** Stream bounded paste chunks through the pane coordinator, rechecking focus ownership between chunks. */
export function createPreviewClipboardPaster(deps: {
  /** Names the session for paste planning; a remote-runtime pty id routes as remote. */
  ptyId: string
  /** Where pasted bytes go when they bypass xterm, e.g. a bracketed paste's closing marker. */
  writeInput: (data: string) => boolean | Promise<boolean>
  captureInput?: () => (() => boolean) | null
  getLocalPasteLimit?: () => number | undefined
  setPasteNotice?: (notice: PreviewPasteNotice) => void
  container: HTMLElement
  getTerminal: () => Terminal | null
  getTerminalInput: () => DashboardCardTerminalInput | null
  isDisposed: () => boolean
}): (activeElementAtDispatch: Element | null, source: PreviewTerminalPasteSource) => Promise<void> {
  return async (activeElementAtDispatch, source) => {
    const inputIsCurrent = deps.captureInput?.()
    if (inputIsCurrent === null) {
      return
    }
    deps.setPasteNotice?.(null)
    const localPasteLimit = deps.getLocalPasteLimit?.()
    let text: string
    try {
      text = await window.api.ui.readClipboardText({ maxBytes: TERMINAL_PASTE_MAX_BYTES })
    } catch {
      return
    }
    const pasteTerminal = deps.getTerminal()
    if (!pasteTerminal || !text) {
      return
    }
    const canContinue = () => inputIsCurrent?.() !== false
    const targetIsCurrent = (): boolean =>
      canContinue() &&
      !deps.isDisposed() &&
      deps.getTerminal() === pasteTerminal &&
      activeElementAtDispatch !== null &&
      document.activeElement === activeElementAtDispatch &&
      deps.container.contains(activeElementAtDispatch)
    if (!targetIsCurrent()) {
      return
    }
    const terminalInput = deps.getTerminalInput()
    const platform = terminalInput?.hostPlatform ?? getShortcutPlatform()
    const plan = await planTerminalPasteWithYield({
      text,
      source,
      target: {
        kind: 'terminal',
        paneId: 0,
        leafId: deps.ptyId,
        ptyId: deps.ptyId,
        runtime: resolveTerminalPasteRuntime({ platform, ptyId: deps.ptyId })
      },
      forceBracketedPasteForMultiline: terminalInput?.forceBracketedMultilineTextPaste,
      windowsInputRecordNewline: terminalInput?.windowsInputRecordPasteNewline,
      terminalBracketedPasteMode: pasteTerminal.modes.bracketedPasteMode
    })
    if (
      plan.mode === 'chunked' &&
      localPasteLimit !== undefined &&
      (plan.bracketed || localPasteLimit === TERMINAL_INPUT_CHUNK_MAX_BYTES)
    ) {
      // Legacy allows one immediate payload, not a series of individually small chunks.
      // Modern bracketed pastes also need one envelope so a render pause cannot strand an opener.
      // Count normalized wire bytes (including any framing or input-record expansion) before IPC.
      await runTerminalPtyInputTransaction(deps.ptyId, async () => {
        const frame: string[] = []
        let bytes = 0
        for (const chunk of iterateTerminalPastePlanChunks(plan)) {
          bytes += getTerminalInputByteLength(chunk)
          if (!targetIsCurrent()) {
            return
          }
          if (bytes > localPasteLimit) {
            deps.setPasteNotice?.('too-large')
            return
          }
          frame.push(chunk)
          await yieldToEventLoop()
        }
        if (targetIsCurrent()) {
          // A failed receipt can follow an accepted prefix. Never report it as a clean refusal or retry.
          let accepted = false
          try {
            accepted = await deps.writeInput(frame.join(''))
          } catch {
            // Delivery can be uncertain after handoff.
          }
          if (!accepted && !deps.isDisposed()) {
            deps.setPasteNotice?.('interrupted')
          }
        }
      })
      return
    }
    await executeTerminalPastePlan(plan, {
      pasteText: (text, options) => pasteTerminalText(pasteTerminal, text, options),
      writePty: (data) => deps.writeInput(data),
      isTargetCurrent: targetIsCurrent,
      // Focus change alone may still close a bracket; a retired input generation must never write.
      canContinue
    })
  }
}
