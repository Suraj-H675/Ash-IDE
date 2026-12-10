// @vitest-environment happy-dom
import { Terminal as SourceTerminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import { expect, it } from 'vitest'
import { activateOrcaTerminalUnicodeProvider } from '../../shared/terminal/appearance/terminal-unicode-provider'
import { createTerminalMirrorTerminal } from './terminal-mirror-terminal'

const write = (terminal: Pick<Terminal, 'write'>, data: string) =>
  new Promise<void>((resolve) => terminal.write(data, resolve))

function cells(terminal: Pick<Terminal, 'buffer' | 'rows' | 'cols'>) {
  const buffer = terminal.buffer.active
  return Array.from({ length: terminal.rows }, (_, y) => {
    const line = buffer.getLine(buffer.baseY + y)
    return Array.from({ length: terminal.cols }, (_, x) => {
      const cell = line?.getCell(x)
      return [cell?.getChars(), cell?.getWidth()]
    })
  })
}

it.each(['🚀', '界', '👩‍💻'])(
  'restores daemon width and wrapping for %s at the row boundary',
  async (wideGlyph) => {
    const source = new SourceTerminal({ cols: 10, rows: 3, allowProposedApi: true })
    const mirror = createTerminalMirrorTerminal()
    const baseline = new Terminal({ cols: 10, rows: 3 })
    try {
      const serialize = new SerializeAddon()
      source.loadAddon(serialize)
      source.loadAddon(new Unicode11Addon())
      activateOrcaTerminalUnicodeProvider(source)
      await write(source, `1234567${wideGlyph}XY`)
      const captured = serialize.serialize({ scrollback: 0 })
      const expected = cells(source)
      expect(expected[0]?.slice(7)).toEqual([
        [wideGlyph, 2],
        ['', 0],
        ['X', 1]
      ])
      expect(expected[1]?.[0]).toEqual(['Y', 1])

      mirror.resize(10, 3)
      mirror.reset()
      await write(mirror, captured)
      expect(cells(mirror)).toEqual(expected)
      expect(mirror.options.disableStdin).toBe(true)

      // Proof this discriminates the previous bare-width renderer for the reported case.
      if (wideGlyph === '🚀') {
        await write(baseline, captured)
        expect(cells(baseline)).not.toEqual(expected)
      }
    } finally {
      baseline.dispose()
      mirror.dispose()
      source.dispose()
    }
  }
)
