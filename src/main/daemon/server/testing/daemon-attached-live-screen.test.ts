import type { Socket } from 'node:net'
import { expect, it, vi } from 'vitest'
import type { TerminalSnapshot } from '../../protocol/terminal-snapshot'
import { getAttachedLiveScreen } from '../daemon-attached-live-screen'

const socket = {} as Socket
const identity = { sessionId: 'terminal-a', incarnationId: 'process-1' }

function fixture() {
  const snapshot = {
    cols: 80,
    rows: 24,
    rehydrateSequences: 'modes:',
    snapshotAnsi: 'visible',
    scrollbackAnsi: 'unrelated scrollback'
  } as TerminalSnapshot
  const reader = {
    attachmentId: 'view-1',
    isCurrent: vi.fn(() => true),
    reportCursorPosition: vi.fn(() => true),
    read: vi.fn(async (_options) => ({ incarnationId: identity.incarnationId, snapshot }))
  }
  const attachments = {
    boundSnapshotReader: vi.fn((id, incarnationId, caller) =>
      id === identity.sessionId && incarnationId === identity.incarnationId && caller === socket
        ? reader
        : null
    )
  }
  return { attachments, reader, snapshot }
}

it('returns only the current screen from the already-bound reader', async () => {
  const { attachments, reader } = fixture()
  expect(await getAttachedLiveScreen(attachments, identity, socket)).toEqual({
    frame: { attachmentId: 'view-1', screen: { cols: 80, rows: 24, data: 'modes:visible' } },
    supportsCursorPositionReport: true
  })
  expect(reader.read).toHaveBeenCalledExactlyOnceWith({ scrollbackRows: 0 })
  expect(reader.reportCursorPosition).not.toHaveBeenCalled()
})

it('does not read a different socket, incarnation or attachment', async () => {
  const { attachments, reader } = fixture()
  expect(await getAttachedLiveScreen(attachments, identity, {} as Socket)).toEqual({ frame: null })
  expect(
    await getAttachedLiveScreen(attachments, { ...identity, incarnationId: 'wrong' }, socket)
  ).toEqual({ frame: null })
  expect(
    await getAttachedLiveScreen(attachments, { ...identity, attachmentId: 'previous' }, socket)
  ).toEqual({ frame: null })
  expect(reader.read).not.toHaveBeenCalled()
})

it('withholds a frame if the original attachment expires during settlement', async () => {
  const { attachments, reader, snapshot } = fixture()
  reader.read.mockImplementationOnce(async () => {
    reader.isCurrent.mockReturnValue(false)
    return { incarnationId: identity.incarnationId, snapshot }
  })
  expect(await getAttachedLiveScreen(attachments, identity, socket)).toEqual({ frame: null })
})
