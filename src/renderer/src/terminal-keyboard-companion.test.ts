// @vitest-environment happy-dom

import { expect, it, vi } from 'vitest'
import type {
  TerminalCompanionEvent,
  TerminalCompanionFrame,
  TerminalKeyboardCompanionApi
} from '../../shared/terminal/replay/terminal-keyboard-companion'
import { installPreviewDomFixture } from './components/dashboard-popout/dashboard-preview-dom-test-fixture'
import * as terminalFactory from './terminal-keyboard-companion-terminal'

it('repaints the local xterm at the latest grid before re-enabling Take control', async () => {
  const resetLayout = installPreviewDomFixture()
  document.body.innerHTML =
    '<div id="screen" hidden></div><p id="status"></p><button id="take" disabled></button><button id="release" disabled></button>'
  const terminal = terminalFactory.createKeyboardCompanionTerminal()
  const create = vi
    .spyOn(terminalFactory, 'createKeyboardCompanionTerminal')
    .mockReturnValue(terminal)
  let publish!: (event: TerminalCompanionEvent) => void
  let finishPaint!: (id: number) => void
  const api: TerminalKeyboardCompanionApi = {
    start: vi.fn(async () => true),
    painted: (id) => finishPaint(id),
    takeControl: vi.fn(async () => false),
    releaseControl: vi.fn(),
    key: vi.fn(async () => false),
    onUpdate: (callback) => {
      publish = callback
      return () => {}
    }
  }
  vi.stubGlobal('keyboardCompanion', api)
  const take = document.querySelector<HTMLButtonElement>('#take')!
  const paint = (id: number, frame: TerminalCompanionFrame) =>
    new Promise<number>((resolve) => {
      finishPaint = resolve
      publish({ type: 'frame', id, frame })
    })
  try {
    await import('./terminal-keyboard-companion')
    const original = {
      cols: 80,
      rows: 24,
      sequence: 0,
      data: 'same terminal',
      keyboard: { applicationCursor: false, applicationKeypad: false }
    }
    expect(await paint(1, original)).toBe(1)
    expect(take.disabled).toBe(false)
    publish({ type: 'control', state: 'refreshing-grid' })
    expect(take.disabled).toBe(true)
    expect(await paint(2, { ...original, cols: 65, rows: 16 })).toBe(2)
    expect([terminal.cols, terminal.rows]).toEqual([65, 16])
    expect(take.disabled).toBe(true)
    publish({ type: 'control', state: 'viewing' })
    expect(take.disabled).toBe(false)
    expect(terminal.options.disableStdin).toBe(true)
    expect(api.takeControl).not.toHaveBeenCalled()
    expect(api.key).not.toHaveBeenCalled()
  } finally {
    window.dispatchEvent(new Event('pagehide'))
    document.body.replaceChildren()
    vi.unstubAllGlobals()
    create.mockRestore()
    resetLayout()
  }
})
