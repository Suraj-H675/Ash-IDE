import type { TerminalMirrorApi } from '../../shared/terminal/replay/terminal-mirror'
import { createTerminalMirrorTerminal } from './terminal-mirror-terminal'
import '@xterm/xterm/css/xterm.css'
import './terminal-mirror.css'

const api = (window as Window & { terminalMirror?: TerminalMirrorApi }).terminalMirror
const screen = document.querySelector<HTMLElement>('#screen')
const status = document.querySelector<HTMLElement>('#status')

if (screen && status) {
  const unavailable = () => {
    screen.hidden = true
    status.hidden = false
    status.textContent = 'This live view is unavailable. It did not start or change the terminal.'
  }

  if (!api) {
    unavailable()
  } else {
    const terminal = createTerminalMirrorTerminal()
    let opened = false
    const off = api.onUpdate((update) => {
      if (update.type === 'unavailable') {
        unavailable()
        return
      }
      status.hidden = true
      screen.hidden = false
      const frame = update.screen
      terminal.resize(frame.cols, frame.rows)
      if (!opened) {
        terminal.open(screen)
        opened = true
      }
      terminal.reset()
      // There is intentionally no onData/onBinary handler, command bridge or grid callback.
      terminal.write(frame.data, () => api.painted(update.id))
    })
    window.addEventListener(
      'pagehide',
      () => {
        off()
        terminal.dispose()
      },
      { once: true }
    )
    void api.start().then((started) => {
      if (!started) {
        unavailable()
      }
    }, unavailable)
  }
}
