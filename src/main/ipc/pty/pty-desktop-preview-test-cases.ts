import { expect, type MockInstance, vi } from 'vitest'
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START
} from '../../../shared/terminal/input/terminal-bracketed-paste-text'
import { TERMINAL_INPUT_CHUNK_MAX_BYTES } from '../../../shared/terminal/input/terminal-input'
import type { TerminalPreviewConnectResult } from '../../../shared/terminal/replay/terminal-preview'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'

type FencedWrite = (
  type: string,
  payload: { sessionId: string; incarnationId?: string; data: string }
) => Promise<unknown>

type PreviewInputFixture = {
  delivered: { id: string; data: string }[]
  fenced: Pick<MockInstance<FencedWrite>, 'mockImplementationOnce'>
  initialGeneration: string
  runtime: Pick<
    OrcaRuntimeService,
    'onPtyData' | 'getPtyOutputSequence' | 'serializeTerminalBuffer'
  >
  dashboardConnect(id: string, previousGeneration?: string): Promise<TerminalPreviewConnectResult>
  dashboardInput(id: string, data: string, generation?: string): Promise<boolean>
  dashboardPaint(id: string, generation: string): unknown
  connectAndPaint(id: string): Promise<string>
  resize(id: string, cols: number, rows: number): void
  close(): void
}

export async function exerciseFramedPreviewPasteRebind(
  f: PreviewInputFixture,
  pty: string,
  paste: string,
  scenario: 'same-view' | 'wrong-generation' | 'unframed-payload' | 'before-first-write'
): Promise<void> {
  const frame =
    BRACKETED_PASTE_START +
    (scenario === 'unframed-payload' ? '\x1b[?1h' : '') +
    paste +
    BRACKETED_PASTE_END
  let dispatched!: () => void
  let acknowledge!: (reply: { accepted: boolean }) => void
  const firstSent = new Promise<void>((resolve) => {
    dispatched = resolve
  })
  const pendingWrite = new Promise<{ accepted: boolean }>((resolve) => {
    acknowledge = resolve
  })
  f.fenced.mockImplementationOnce((_type, { sessionId, data }) => {
    f.delivered.push({ id: sessionId, data })
    dispatched()
    return pendingWrite
  })
  try {
    const started = f.dashboardInput(pty, frame)
    if (scenario === 'before-first-write') {
      // Renderer activity invalidates while Runtime is still awaiting input preflight.
      f.resize(pty, 95, 24)
      expect(await started).toBe(false)
      expect(f.delivered).toEqual([])
      return
    }
    await Promise.race([
      firstSent,
      started.then(() => {
        throw new Error('The framed paste was refused before its first wire write')
      })
    ])
    expect(f.delivered[0]?.data.startsWith(BRACKETED_PASTE_START)).toBe(true)
    const waiting = f.dashboardInput(pty, frame)
    f.resize(pty, 95, 24)
    expect(await f.dashboardInput(pty, 'new input while suspended')).toBe(false)
    const next = await f.dashboardConnect(
      pty,
      scenario === 'wrong-generation' ? 'different' : f.initialGeneration
    )
    expect(next.localPaint?.canAcknowledge).toBe(true)
    acknowledge({ accepted: true })
    const mayDrain = scenario === 'same-view'
    expect(await started).toBe(mayDrain)
    expect(await waiting).toBe(false)
    expect(f.delivered.map(({ data }) => data).join('')).toBe(
      mayDrain ? frame : frame.slice(0, TERMINAL_INPUT_CHUNK_MAX_BYTES)
    )
    expect(f.dashboardPaint(pty, next.localPaint!.generation)).toBe(true)
  } finally {
    acknowledge({ accepted: false })
    f.close()
  }
}

export async function exercisePreviewPaintCatchup(
  f: PreviewInputFixture,
  pty: string
): Promise<void> {
  try {
    const captured = await f.dashboardConnect(pty)
    const generation = captured.localPaint!.generation
    expect(captured.localPaint!.canAcknowledge).toBe(true)
    // No fake renderer has acknowledged the Main live batch that now contains this mode change.
    f.runtime.onPtyData(pty, '\x1b[?1h', performance.now())
    expect(f.dashboardPaint(pty, generation)).toBe('refresh')
    expect(await f.dashboardInput(pty, 'stale parser key', generation)).toBe(false)
    await f.connectAndPaint(pty)
    expect(await f.dashboardInput(pty, '\x1bOA')).toBe(true)
    f.runtime.onPtyData(pty, 'ordinary live output after readiness', performance.now())
    expect(await f.dashboardInput(pty, 'no steady-state lockstep')).toBe(true)
  } finally {
    f.close()
  }
}

export async function exerciseLaggingPreviewSnapshot(
  f: PreviewInputFixture,
  pty: string
): Promise<void> {
  try {
    f.runtime.onPtyData(pty, '\x1b[?1h', performance.now())
    expect(f.runtime.getPtyOutputSequence(pty)).toBeGreaterThan(0)
    vi.spyOn(f.runtime, 'serializeTerminalBuffer').mockResolvedValueOnce({
      data: 'pre-transition snapshot',
      cols: 80,
      rows: 24,
      seq: 0,
      source: 'renderer'
    })
    const stale = await f.dashboardConnect(pty)
    expect(stale.replay).toEqual([])
    expect(stale.localPaint?.canAcknowledge).toBe(false)
    expect(f.dashboardPaint(pty, stale.localPaint!.generation)).toBe(false)
  } finally {
    f.close()
  }
}
