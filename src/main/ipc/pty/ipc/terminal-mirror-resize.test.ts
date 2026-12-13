import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalMirrorEvent } from '../../../../shared/terminal/replay/terminal-mirror'
import { TerminalMirrorFeed, TERMINAL_MIRROR_SAMPLE_INTERVAL_MS } from '../../terminal-mirror-feed'
import { observeAcceptedLocalPtyResize } from '../delivery/local-pty-resize-observer'
import type { PtyIpcSession } from '../session'
import { installPtyResizeVisibilityIpc } from './resize-visibility'

const mocks = vi.hoisted(() => ({
  callbacks: new Map<string, (event: unknown, payload: unknown) => void>(),
  provider: { resize: vi.fn() }
}))

vi.mock('../provider/registry', () => ({
  getLocalPtyProvider: () => mocks.provider,
  tryGetProviderForPty: () => mocks.provider,
  closeStartupQueryAuthorityForPty: vi.fn()
}))
vi.mock('../pty-host-bindings', () => ({
  getPtyIpc: () => ({
    on: (channel: string, callback: (event: unknown, payload: unknown) => void) =>
      mocks.callbacks.set(channel, callback),
    removeAllListeners: (channel: string) => mocks.callbacks.delete(channel),
    handle: vi.fn(),
    removeHandler: vi.fn()
  })
}))
vi.mock('./terminal-view-attributes-ipc', () => ({
  installTerminalViewAttributesIpc: vi.fn()
}))

afterEach(() => {
  mocks.provider.resize.mockReset()
  mocks.callbacks.clear()
  vi.useRealTimers()
})

it('refreshes the bound alternate screen after an accepted primary resize with no incoming PTY output', async () => {
  vi.useFakeTimers()
  const viewPty = 'mirror-source'
  let cols = 80
  let rows = 24
  let sequence = 0
  mocks.provider.resize.mockImplementation((id, nextCols, nextRows) => {
    if (id === viewPty) {
      cols = nextCols
      rows = nextRows
    }
  })
  const runtime = {
    isResizeSuppressed: vi.fn(() => false),
    getDriver: () => ({ kind: 'desktop' }),
    onExternalPtyResize: vi.fn()
  }
  // Exercise the actual pty:resize registration; no Electron, provider attachment or terminal is started.
  const session = { runtime } as unknown as PtyIpcSession
  installPtyResizeVisibilityIpc(session)
  const resize = (id: string, nextCols: number, nextRows: number) =>
    mocks.callbacks.get('pty:resize')!({}, { id, cols: nextCols, rows: nextRows })
  const updates: TerminalMirrorEvent[] = []
  const read = vi.fn(async () => ({
    attachmentId: 'original-attachment',
    screen: { cols, rows, data: `\u001b[?1049hlayout=${cols}x${rows}` }
  }))
  let unsubscribe = () => {}
  const feed = new TerminalMirrorFeed(
    { isCurrent: () => true, read },
    'original-attachment',
    (event) => updates.push(event),
    () => ++sequence,
    () => unsubscribe()
  )
  unsubscribe = observeAcceptedLocalPtyResize(viewPty, () => feed.invalidate())
  try {
    feed.invalidate()
    await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    feed.painted(1)
    resize('some-other-terminal', 100, 30)
    runtime.isResizeSuppressed.mockReturnValueOnce(true)
    resize(viewPty, 40, 10)
    await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    expect(read).toHaveBeenCalledTimes(1)
    expect(updates).toHaveLength(1)

    // Workbench re-registration changes its renderer handler, not the independent view's observer.
    installPtyResizeVisibilityIpc(session)
    resize(viewPty, 100, 35)
    await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    expect(updates.at(-1)).toEqual({
      type: 'screen',
      id: 2,
      screen: { cols: 100, rows: 35, data: '\u001b[?1049hlayout=100x35' }
    })
    expect(mocks.provider.resize.mock.calls).toEqual([
      ['some-other-terminal', 100, 30],
      [viewPty, 100, 35]
    ])
    expect(runtime.onExternalPtyResize).toHaveBeenLastCalledWith(viewPty, 100, 35)
  } finally {
    feed.close()
  }
  resize(viewPty, 120, 40)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(read).toHaveBeenCalledTimes(2)
})
