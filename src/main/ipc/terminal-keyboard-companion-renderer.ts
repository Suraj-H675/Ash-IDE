import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type { TerminalCompanionEvent } from '../../shared/terminal/replay/terminal-keyboard-companion'
import { abortWhenRendererGone } from './renderer-lifetime-abort'

export function bindCompanionRenderer(
  contents: WebContents,
  frame: WebFrameMain,
  url: string,
  onSendFailure: () => void
) {
  const lifetime = abortWhenRendererGone(contents)
  const currentDocument = () =>
    !lifetime.signal.aborted &&
    !contents.isDestroyed() &&
    !frame.detached &&
    contents.mainFrame === frame &&
    frame.url === url
  return {
    lifetime,
    currentDocument,
    matches(event: IpcMainInvokeEvent) {
      return currentDocument() && event.sender === contents && event.senderFrame === frame
    },
    send(result: TerminalCompanionEvent) {
      if (currentDocument()) {
        try {
          frame.send('keyboardCompanion:update', result)
        } catch {
          onSendFailure()
        }
      }
    }
  }
}
