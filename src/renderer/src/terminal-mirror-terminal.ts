import { Terminal } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { activateOrcaTerminalUnicodeProvider } from '../../shared/terminal/appearance/terminal-unicode-provider'

export function createTerminalMirrorTerminal(): Terminal {
  const terminal = new Terminal({
    allowProposedApi: true,
    disableStdin: true,
    scrollback: 0,
    fontSize: 13,
    theme: { background: '#111318', foreground: '#e6e8ef' },
    linkHandler: { activate: () => {} }
  })
  // Width decisions are baked into cells; match the daemon before the first frame.
  terminal.loadAddon(new Unicode11Addon())
  activateOrcaTerminalUnicodeProvider(terminal)
  terminal.parser.registerOscHandler(52, () => true)
  return terminal
}
