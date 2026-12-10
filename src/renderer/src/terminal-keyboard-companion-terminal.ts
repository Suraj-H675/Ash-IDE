import { Terminal } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { activateOrcaTerminalUnicodeProvider } from '../../shared/terminal/appearance/terminal-unicode-provider'
import type { TerminalCompanionFrame } from '../../shared/terminal/replay/terminal-keyboard-companion'

export function createKeyboardCompanionTerminal(): Terminal {
  const terminal = new Terminal({
    allowProposedApi: true,
    disableStdin: true,
    scrollback: 0,
    fontSize: 13,
    theme: { background: '#111318', foreground: '#e6e8ef' },
    linkHandler: { activate: () => {} }
  })
  terminal.loadAddon(new Unicode11Addon())
  activateOrcaTerminalUnicodeProvider(terminal)
  terminal.parser.registerOscHandler(52, () => true)
  return terminal
}

/** The actual keyboard checkpoint takes precedence over the visual alt-screen replay. */
export function companionSnapshotAnsi(frame: TerminalCompanionFrame): string {
  if (!frame.keyboard) {
    return frame.data
  }
  const cursor = frame.keyboard.applicationCursor ? 'h' : 'l'
  const keypad = frame.keyboard.applicationKeypad ? '=' : '>'
  return `${frame.data}\x1b[?1${cursor}\x1b${keypad}`
}

const applicationKeypad: Readonly<Record<string, string>> = {
  NumpadEnter: 'M',
  Numpad0: 'p',
  Numpad1: 'q',
  Numpad2: 'r',
  Numpad3: 's',
  Numpad4: 't',
  Numpad5: 'u',
  Numpad6: 'v',
  Numpad7: 'w',
  Numpad8: 'x',
  Numpad9: 'y',
  NumpadMultiply: 'j',
  NumpadAdd: 'k',
  NumpadComma: 'l',
  NumpadSubtract: 'm',
  NumpadDecimal: 'n',
  NumpadDivide: 'o',
  NumpadEqual: 'X'
}

/** Pinned xterm's legacy evaluator ignores keypad application mode (even NumpadEnter emits CR). */
export function companionKeyboardData(
  terminal: Terminal,
  { key, domEvent }: { key: string; domEvent: KeyboardEvent }
): string | null {
  if (!terminal.modes.applicationKeypadMode || !domEvent.code.startsWith('Numpad')) {
    return key
  }
  const keypad = applicationKeypad[domEvent.code]
  return keypad && !domEvent.altKey && !domEvent.ctrlKey && !domEvent.metaKey && !domEvent.shiftKey
    ? `\x1bO${keypad}`
    : null
}
