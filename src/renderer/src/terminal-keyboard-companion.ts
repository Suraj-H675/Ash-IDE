import {
  isCompanionKeyData,
  type TerminalCompanionState,
  type TerminalKeyboardCompanionApi
} from '../../shared/terminal/replay/terminal-keyboard-companion'
import {
  companionKeyboardData,
  companionSnapshotAnsi,
  createKeyboardCompanionTerminal
} from './terminal-keyboard-companion-terminal'
import '@xterm/xterm/css/xterm.css'
import './terminal-mirror.css'

const api = (window as Window & { keyboardCompanion?: TerminalKeyboardCompanionApi })
  .keyboardCompanion
const screen = document.querySelector<HTMLElement>('#screen')
const status = document.querySelector<HTMLElement>('#status')
const take = document.querySelector<HTMLButtonElement>('#take')
const release = document.querySelector<HTMLButtonElement>('#release')

if (api && screen && status && take && release) {
  const terminal = createKeyboardCompanionTerminal()
  let state: TerminalCompanionState = 'viewing'
  let opened = false
  let painting = false
  let supported = false
  let taking = false
  let gridRefreshes = 0
  let note: string | undefined
  const renderControls = () => {
    take.disabled = !opened || painting || !supported || taking || state !== 'viewing'
    release.disabled = state !== 'controlling'
    terminal.options.disableStdin = state !== 'controlling' || painting || !supported
    if (state === 'refreshing-grid') {
      status.textContent = 'Viewing only. Waiting for the terminal grid to settle.'
      return
    }
    status.textContent =
      state === 'unavailable'
        ? 'The connection or grid changed. Close this companion and reopen it from the main terminal.'
        : state === 'releasing'
          ? 'Finishing the last key before releasing control…'
          : painting
            ? state === 'controlling'
              ? 'Input paused while the terminal refreshes.'
              : 'Viewing only. Waiting for the terminal to refresh.'
            : !supported && opened
              ? 'Use the main terminal for this keyboard mode.'
              : (note ??
                (state === 'controlling'
                  ? 'You have control. Click inside the terminal to type.'
                  : 'Viewing only. Select Take control to type here.'))
  }
  // onKey is the DOM keyboard path; onData would also forward paste, mouse and parser replies.
  terminal.onKey((event) => {
    const key = companionKeyboardData(terminal, event)
    const { domEvent } = event
    if (!domEvent.isTrusted || state !== 'controlling' || painting || !supported) {
      return
    }
    if (!isCompanionKeyData(key)) {
      note = 'Use the main terminal for this keyboard shortcut.'
      renderControls()
      return
    }
    void api
      .key(key)
      .catch(() => false)
      .then((accepted) => {
        if (!accepted) {
          note = 'Key not confirmed. Check the terminal before retrying.'
          renderControls()
        }
      })
  })
  const off = api.onUpdate((update) => {
    if (update.type === 'control') {
      state = update.state
      if (state === 'refreshing-grid') {
        gridRefreshes++
        note = undefined
      }
      renderControls()
      return
    }
    painting = true
    if (terminal.cols !== update.frame.cols || terminal.rows !== update.frame.rows) {
      terminal.resize(update.frame.cols, update.frame.rows)
    }
    if (!opened) {
      screen.hidden = false
      terminal.open(screen)
      opened = true
    }
    renderControls()
    terminal.reset()
    terminal.write(companionSnapshotAnsi(update.frame), () => {
      painting = false
      supported = !!update.frame.keyboard
      api.painted(update.id)
      renderControls()
    })
  })
  take.addEventListener('click', (event) => {
    if (!event.isTrusted || take.disabled) {
      return
    }
    taking = true
    const attemptedGrid = gridRefreshes
    note = undefined
    renderControls()
    void api
      .takeControl()
      .catch(() => false)
      .then((accepted) => {
        taking = false
        if (!accepted && state === 'viewing' && attemptedGrid === gridRefreshes) {
          note = 'Control is not available yet. Wait for the terminal or paste, then try again.'
        }
        renderControls()
      })
  })
  release.addEventListener('click', (event) => {
    if (event.isTrusted && !release.disabled) {
      api.releaseControl()
    }
  })
  window.addEventListener(
    'pagehide',
    () => {
      off()
      terminal.dispose()
    },
    { once: true }
  )
  void api
    .start()
    .catch(() => false)
    .then((started) => {
      if (!started) {
        state = 'unavailable'
        renderControls()
      }
    })
}
