import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  BoundTerminalMirrorScreen,
  TerminalMirrorEvent
} from '../../shared/terminal/replay/terminal-mirror'
import {
  TerminalMirrorFeed,
  TERMINAL_MIRROR_PAINT_TIMEOUT_MS,
  TERMINAL_MIRROR_SAMPLE_INTERVAL_MS
} from './terminal-mirror-feed'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function fixture() {
  let id = 0
  const events: TerminalMirrorEvent[] = []
  const screen = { data: 'screen', cols: 80, rows: 24 }
  const first = { attachmentId: 'view-1', screen }
  const source = {
    isCurrent: vi.fn(() => true),
    read: vi.fn<(attachmentId?: string) => Promise<BoundTerminalMirrorScreen | null>>()
  }
  source.read.mockResolvedValue(first)
  const release = vi.fn()
  const feed = new TerminalMirrorFeed(
    source,
    first.attachmentId,
    (event) => events.push(event),
    () => ++id,
    release
  )
  return { feed, source, first, events, release }
}

it('samples an existing terminal on output, coalesces flood and never polls or retires a quiet acknowledged view', async () => {
  const { feed, source, first, events, release } = fixture()
  feed.invalidate()
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(events).toEqual([{ type: 'screen', id: 1, screen: first.screen }])
  for (let i = 0; i < 1000; i++) {
    feed.invalidate()
  }
  feed.painted(0)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(source.read).toHaveBeenCalledTimes(1)
  feed.painted(1)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(source.read.mock.calls).toEqual([['view-1'], ['view-1']])
  feed.painted(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(source.read).toHaveBeenCalledTimes(2)
  expect(events).toHaveLength(2)
  expect(release).not.toHaveBeenCalled()
})

it('cancels its pending paint deadline when the viewer closes', async () => {
  const { feed, source, first, events, release } = fixture()
  feed.invalidate()
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  feed.close()
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_PAINT_TIMEOUT_MS)
  expect(events).toEqual([{ type: 'screen', id: 1, screen: first.screen }])
  expect(source.read).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
})

it('does not publish a snapshot that completes after window close or source replacement', async () => {
  for (const race of ['close', 'replacement']) {
    const { feed, source, first, events, release } = fixture()
    let resolve!: (frame: BoundTerminalMirrorScreen) => void
    source.read.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      })
    )
    feed.invalidate()
    await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    if (race === 'close') {
      feed.close()
    } else {
      source.isCurrent.mockReturnValue(false)
    }
    resolve(first)
    await Promise.resolve()
    expect(events).toEqual(race === 'close' ? [] : [{ type: 'unavailable' }])
    expect(release).toHaveBeenCalledTimes(1)
  }
})

it('declines a different attachment even if it comes back under the same session', async () => {
  const { feed, source, first, events, release } = fixture()
  feed.invalidate()
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  feed.painted(1)
  source.read.mockResolvedValue({ ...first, attachmentId: 'view-2' })
  feed.invalidate()
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(events.at(-1)).toEqual({ type: 'unavailable' })
  expect(events.filter((e) => e.type === 'screen')).toHaveLength(1)
  expect(release).toHaveBeenCalledTimes(1)
})
