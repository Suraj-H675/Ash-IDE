// @vitest-environment happy-dom

import { act, cleanup, render, screen } from '@testing-library/react'
import { Terminal } from '@xterm/xterm'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  TerminalPreviewConnectResult,
  TerminalPreviewDataPayload,
  TerminalPreviewPaintResult
} from '../../../../shared/terminal/replay/terminal-preview'
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START
} from '../../../../shared/terminal/input/terminal-bracketed-paste-text'
import {
  TERMINAL_INPUT_CHUNK_MAX_BYTES,
  TERMINAL_INPUT_MAX_BYTES
} from '../../../../shared/terminal/input/terminal-input'
import { APP_MENU_PASTE_EVENT } from '@/lib/app-menu-paste'
import { AgentTerminalPreview } from './AgentTerminalPreview'
import { installPreviewDomFixture } from './dashboard-preview-dom-test-fixture'

vi.mock('@/store', () => {
  const state = { settings: null, keybindings: [] }
  return {
    useAppStore: Object.assign((select: (value: typeof state) => unknown) => select(state), {
      getState: () => state
    })
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const id = 'local-preview-readiness'
const frame = (
  generation: string,
  mode = '',
  pasteMaxBytes = TERMINAL_INPUT_MAX_BYTES
): TerminalPreviewConnectResult => ({
  snapshot: { data: mode, cols: 80, rows: 24, seq: 10, kittyKeyboardFlags: 0 },
  replay: [],
  localPaint: { generation, canAcknowledge: true, pasteMaxBytes }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the old view visible but drops keys and pending paste until the current xterm paint completes', async () => {
  const undoFixture = installPreviewDomFixture()
  const pendingClipboard = deferred<string>()
  const readClipboardText = vi.fn(() => pendingClipboard.promise)
  const painted = vi
    .fn(async (): Promise<TerminalPreviewPaintResult> => true)
    .mockResolvedValueOnce('refresh')
  const input = vi.fn(async (_id: string, _data: string, _generation?: string) => true)
  const second = deferred<TerminalPreviewConnectResult>()
  const connect = vi
    .fn<() => Promise<TerminalPreviewConnectResult>>()
    .mockResolvedValueOnce(frame('overtaken', 'superseded screen'))
    .mockResolvedValueOnce(frame('initial', '\x1b[?1hold screen'))
    .mockReturnValueOnce(second.promise)
  let notify!: (payload: TerminalPreviewDataPayload) => void

  vi.stubGlobal('api', {
    ui: { readClipboardText },
    terminalPreview: {
      connect,
      input,
      painted,
      fit: vi.fn(async () => null),
      ack: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
      onData: (listen: typeof notify) => {
        notify = listen
        return () => {}
      }
    }
  })

  const opened: Terminal[] = []
  const open = Terminal.prototype.open
  vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, node) {
    opened.push(this)
    open.call(this, node)
  })
  const callbacks: (() => void)[] = []
  const write = Terminal.prototype.write
  vi.spyOn(Terminal.prototype, 'write').mockImplementation(function (this: Terminal, data, done) {
    // Run the real parser, but hold the renderer's confirmation for the empty completion marker.
    write.call(this, data, data === '' && done ? () => callbacks.push(done) : done)
  })
  const send = (data: string) => opened[0].input(data)
  const paste = () =>
    window.dispatchEvent(new CustomEvent(APP_MENU_PASTE_EVENT, { cancelable: true }))
  try {
    const mounted = render(<AgentTerminalPreview ptyId={id} />)
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    const terminal = opened[0]
    expect(screen.getByRole('status').textContent).toMatch(/input paused/i)
    send('too early')
    expect(input).not.toHaveBeenCalled()
    expect(painted).not.toHaveBeenCalled()
    await act(async () => callbacks.shift()?.())
    expect(painted).toHaveBeenCalledExactlyOnceWith(id, 'overtaken')
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    send('new frame still must parse')
    expect(input).not.toHaveBeenCalled()
    await act(async () => callbacks.shift()?.())
    expect(painted).toHaveBeenLastCalledWith(id, 'initial')
    expect(terminal.modes.applicationCursorKeysMode).toBe(true)
    send('first ready key')
    expect(input).toHaveBeenCalledExactlyOnceWith(id, 'first ready key', 'initial')
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toMatch(/old screen/)

    // A clipboard read already started on the old generation must not land after a new paint.
    paste()
    expect(readClipboardText).toHaveBeenCalledTimes(1)
    act(() => notify({ type: 'input-paused', ptyId: id, generation: 'initial' }))
    expect(screen.getByRole('status').textContent).toMatch(/input paused/i)
    send('key before resync')
    paste()
    expect(readClipboardText).toHaveBeenCalledTimes(1)
    act(() => notify({ type: 'resync', ptyId: id, generation: 'initial' }))
    expect(connect).toHaveBeenCalledTimes(3)
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toMatch(/old screen/)
    send('key from old parser')

    await act(async () => {
      second.resolve({
        ...frame('replacement'),
        replay: [{ data: '\x1b[?1h\x1b[?2004h', mode: 'live' }]
      })
    })
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    expect(terminal.modes.applicationCursorKeysMode).toBe(true)
    expect(terminal.modes.bracketedPasteMode).toBe(true)
    send('key while paint confirmation is held')
    expect(input).toHaveBeenCalledTimes(1)
    expect(painted).toHaveBeenCalledTimes(2)

    await act(async () => callbacks.shift()?.())
    expect(painted).toHaveBeenLastCalledWith(id, 'replacement')
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => pendingClipboard.resolve('old paste must not land'))
    send('\x1bOA')
    expect(input.mock.calls).toEqual([
      [id, 'first ready key', 'initial'],
      [id, '\x1bOA', 'replacement']
    ])
    const body = 'x'.repeat(70 * 1024)
    readClipboardText.mockResolvedValueOnce(body)
    input.mockImplementationOnce(async () => {
      notify({ type: 'input-paused', ptyId: id, generation: 'replacement' })
      return true
    })
    paste()
    await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(3))
    expect(input).toHaveBeenLastCalledWith(
      id,
      BRACKETED_PASTE_START + body + BRACKETED_PASTE_END,
      'replacement'
    )
    connect.mockResolvedValueOnce(frame('interrupted', '\x1b[?2004h'))
    act(() => notify({ type: 'resync', ptyId: id, generation: 'replacement' }))
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    await act(async () => callbacks.shift()?.())
    readClipboardText.mockResolvedValueOnce(body)
    input.mockResolvedValueOnce(false)
    paste()
    await vi.waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/check the terminal before retrying/i)
    )
    expect(input).toHaveBeenCalledTimes(4)

    connect.mockResolvedValueOnce(frame('legacy', '\x1b[?2004h', TERMINAL_INPUT_CHUNK_MAX_BYTES))
    act(() => notify({ type: 'resync', ptyId: id, generation: 'interrupted' }))
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    await act(async () => callbacks.shift()?.())
    readClipboardText.mockResolvedValueOnce(body)
    paste()
    await vi.waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/use the main terminal/i)
    )
    expect(input).toHaveBeenCalledTimes(4)
    send('ordinary key still works')
    expect(input).toHaveBeenLastCalledWith(id, 'ordinary key still works', 'legacy')

    readClipboardText.mockResolvedValueOnce('small')
    paste()
    await vi.waitFor(() =>
      expect(input).toHaveBeenLastCalledWith(
        id,
        `${BRACKETED_PASTE_START}small${BRACKETED_PASTE_END}`,
        'legacy'
      )
    )
    expect(screen.queryByRole('status')).toBeNull()

    // The raw text is exactly the old owner cap, but its actual bracketed xterm output is larger.
    readClipboardText.mockResolvedValueOnce('x'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES))
    paste()
    await vi.waitFor(() => {
      expect(input.mock.calls.length > 6 || Boolean(screen.queryByRole('status'))).toBe(true)
    })
    expect(input).toHaveBeenCalledTimes(6)
    expect(screen.getByRole('status').textContent).toMatch(/use the main terminal/i)

    // No raw-source cutoff: CRLF normalization can make the actual wrapped payload fit.
    const normalized = 'y'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES - 39) + '\r'.repeat(20)
    readClipboardText.mockResolvedValueOnce(normalized.replaceAll('\r', '\r\n'))
    paste()
    await vi.waitFor(() =>
      expect(input).toHaveBeenLastCalledWith(
        id,
        BRACKETED_PASTE_START + normalized + BRACKETED_PASTE_END,
        'legacy'
      )
    )
    expect(screen.queryByRole('status')).toBeNull()

    const endBracketedMode = '\x1b[?2004l'
    act(() =>
      notify({
        type: 'data',
        ptyId: id,
        data: endBracketedMode,
        bytes: endBracketedMode.length,
        generation: 'legacy'
      })
    )
    await vi.waitFor(() => expect(terminal.modes.bracketedPasteMode).toBe(false))
    const unframed = 'z'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES)
    readClipboardText.mockResolvedValueOnce(unframed)
    paste()
    await vi.waitFor(() => expect(input).toHaveBeenLastCalledWith(id, unframed, 'legacy'))

    const expectLegacyRefusal = async (clipboard: string) => {
      const readsBefore = readClipboardText.mock.calls.length
      const writesBefore = input.mock.calls.length
      readClipboardText.mockResolvedValueOnce(clipboard)
      await act(async () => {
        paste()
      })
      expect(readClipboardText).toHaveBeenCalledTimes(readsBefore + 1)
      await vi.waitFor(() => {
        expect(
          input.mock.calls.length > writesBefore || Boolean(screen.queryByRole('status'))
        ).toBe(true)
      })
      expect(input).toHaveBeenCalledTimes(writesBefore)
      expect(screen.getByRole('status').textContent).toMatch(/use the main terminal/i)
    }
    await expectLegacyRefusal(`${unframed}z`)

    // 65,537 unframed bytes after CRLF normalization crosses the renderer chunk threshold.
    const normalizedChunked = `${'c'.repeat(65_520)}${'\r\n'.repeat(17)}`
    await expectLegacyRefusal(normalizedChunked)

    mounted.rerender(
      <AgentTerminalPreview
        ptyId={id}
        terminalInput={{
          hostPlatform: 'linux',
          localWindowsConpty: false,
          windowsShiftEnterEncoding: 'alt-enter',
          ctrlEnterCsiU: false,
          kittyKeyboardAdvertised: true,
          forceBracketedMultilineTextPaste: true
        }}
      />
    )
    await expectLegacyRefusal(`${'f'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES - 1)}\n`)
    mounted.rerender(
      <AgentTerminalPreview
        ptyId={id}
        terminalInput={{
          hostPlatform: 'win32',
          localWindowsConpty: true,
          windowsShiftEnterEncoding: 'csi-u',
          ctrlEnterCsiU: false,
          kittyKeyboardAdvertised: false,
          windowsInputRecordPasteNewline: 'csi-u'
        }}
      />
    )
    // Input records expand each line break. This is chunked despite a small source clipboard.
    await expectLegacyRefusal('\r\n'.repeat(9_500))

    mounted.rerender(<AgentTerminalPreview ptyId={id} />)
    connect.mockResolvedValueOnce(frame('modern-unframed'))
    act(() => notify({ type: 'resync', ptyId: id, generation: 'legacy' }))
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    await act(async () => callbacks.shift()?.())
    const beforeModernPaste = input.mock.calls.length
    readClipboardText.mockResolvedValueOnce(normalizedChunked)
    paste()
    await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(beforeModernPaste + 5))
    expect(
      input.mock.calls
        .slice(beforeModernPaste)
        .map(([, data]) => data)
        .join('')
    ).toBe(normalizedChunked.replaceAll('\r\n', '\r'))
    const writesBeforeDrift = input.mock.calls.length
    const connectsBeforeDrift = connect.mock.calls.length
    connect
      .mockResolvedValueOnce(frame('drifting-one'))
      .mockResolvedValueOnce(frame('drifting-two'))
    painted.mockResolvedValueOnce('refresh').mockResolvedValueOnce('refresh')
    act(() => notify({ type: 'resync', ptyId: id, generation: 'modern-unframed' }))
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    await act(async () => callbacks.shift()?.())
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    await act(async () => callbacks.shift()?.())
    expect(connect).toHaveBeenCalledTimes(connectsBeforeDrift + 2)
    expect(screen.getByRole('status').textContent).toMatch(/input unavailable/i)
    send('still paused after unsuccessful catch-up')
    expect(input).toHaveBeenCalledTimes(writesBeforeDrift)
  } finally {
    cleanup()
    undoFixture()
  }
})
