// @vitest-environment happy-dom

import { isCompanionKeyData } from '../../shared/terminal/replay/terminal-keyboard-companion'
import { afterEach, expect, it, vi } from 'vitest'
import { installPreviewDomFixture } from './components/dashboard-popout/dashboard-preview-dom-test-fixture'
import {
  companionKeyboardData,
  companionSnapshotAnsi,
  createKeyboardCompanionTerminal
} from './terminal-keyboard-companion-terminal'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('restores actual alternate keyboard modes before real xterm encodes a key; parser replies are not keys', async () => {
  const resetLayout = installPreviewDomFixture()
  const screen = document.createElement('div')
  document.body.append(screen)
  const terminal = createKeyboardCompanionTerminal()
  const keys: string[] = []
  const reports: string[] = []
  terminal.onKey((event) => {
    const key = companionKeyboardData(terminal, event)
    if (isCompanionKeyData(key)) {
      keys.push(key)
    }
  })
  terminal.onData((data) => reports.push(data))
  try {
    terminal.open(screen)
    terminal.options.disableStdin = false
    const checkpoint = {
      data: '\x1b[?1049h\x1b[?1lTUI',
      cols: 80,
      rows: 24,
      sequence: 16,
      keyboard: { applicationCursor: true, applicationKeypad: true }
    }
    await new Promise<void>((resolve) => terminal.write(companionSnapshotAnsi(checkpoint), resolve))
    expect(terminal.buffer.active.type).toBe('alternate')
    expect(terminal.modes.applicationCursorKeysMode).toBe(true)
    expect(terminal.modes.applicationKeypadMode).toBe(true)

    const textarea = screen.querySelector('textarea')!
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', bubbles: true })
    Object.defineProperty(up, 'keyCode', { value: 38 })
    textarea.dispatchEvent(up)
    expect(keys).toEqual(['\x1bOA'])
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'NumpadEnter',
      location: 3,
      bubbles: true
    })
    Object.defineProperty(enter, 'keyCode', { value: 13 })
    textarea.dispatchEvent(enter)
    expect(reports.at(-1)).toBe('\r') // pinned xterm's base encoder is not application-keypad aware
    expect(keys).toEqual(['\x1bOA', '\x1bOM'])
    await new Promise<void>((resolve) => terminal.write('\x1b[6n', resolve))
    expect(reports.at(-1)?.startsWith('\x1b[')).toBe(true)
    expect(reports.at(-1)?.slice(2)).toMatch(/^\d+;\d+R$/)
    expect(keys).toEqual(['\x1bOA', '\x1bOM'])
    for (const data of ['\x1b[200~', '\x1b[201~', '\x1b[I', '\x1b[1;2R', '\x1b[<0;4;5M']) {
      expect(isCompanionKeyData(data)).toBe(false)
    }
  } finally {
    terminal.dispose()
    screen.remove()
    resetLayout()
  }
})

it('accepts Unicode scalar and ordinary control keys, not C1 or broken UTF-16 payloads', () => {
  for (const key of ['a', '🚀', '\r', '\x03', '\x1b', '\x7f']) {
    expect(isCompanionKeyData(key)).toBe(true)
    expect(isCompanionKeyData(`\x1b${key}`)).toBe(true)
  }
  for (const key of ['\x80', '\x9b', '\x9f', '\ud800', '\udfff']) {
    expect(isCompanionKeyData(key)).toBe(false)
    expect(isCompanionKeyData(`\x1b${key}`)).toBe(false)
  }
})
