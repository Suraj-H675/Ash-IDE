import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, Listener[]>()
  const emitter = {
    on(channel: string, listener: Listener) {
      const current = listeners.get(channel) ?? []
      current.push(listener)
      listeners.set(channel, current)
      return emitter
    },
    emit(channel: string, ...args: unknown[]) {
      for (const listener of (listeners.get(channel) ?? []).slice()) {
        listener(...args)
      }
    },
    removeListener(channel: string, listener: Listener) {
      listeners.set(
        channel,
        (listeners.get(channel) ?? []).filter((value) => value !== listener)
      )
      return emitter
    },
    removeAllListeners() {
      listeners.clear()
    },
    handle: vi.fn(),
    removeHandler: vi.fn()
  }
  return emitter
})
vi.mock('electron', () => ({ ipcMain: ipc, Menu: {}, Notification: vi.fn() }))
vi.mock('../i18n/main-i18n', () => ({
  translateMain: (_key: string, fallback: string) => fallback
}))
vi.mock('./main-window-visual-lifecycle', () => ({ syncTrafficLightPosition: vi.fn() }))
vi.mock('./dashboard-popout-window', () => ({ resumeDashboardPopoutBoundsPersistence: vi.fn() }))

import { installMainWindowCloseLifecycle } from './main-window-close-lifecycle'
import { completeQuitAttempt } from '../startup/quit/complete-quit-attempt'

function windowFixture() {
  const frame = { detached: false }
  const sender = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: frame,
    isCrashed: () => false,
    send: vi.fn()
  })
  let destroyed = false
  let quitting = false
  const window = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => destroyed,
    close: () => {
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      window.emit('close', event)
      if (!event.defaultPrevented) {
        destroyed = true
        window.emit('closed')
      }
    }
  })
  const event = { sender, senderFrame: frame }
  const args = {
    mainWindow: window,
    rendererWebContentsId: sender.id,
    store: null,
    focus: { isRendererProcessGone: () => false },
    state: { freezeBoundsOnQuit: vi.fn(), resumeBoundsPersistence: vi.fn() },
    opts: {
      getIsQuitting: () => quitting,
      onQuitAborted: () => {
        quitting = false
      }
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only native event/IPC and unrelated bounds/focus ports are substituted.
  const lifecycle = installMainWindowCloseLifecycle(
    args as unknown as Parameters<typeof installMainWindowCloseLifecycle>[0]
  )
  const retirement = vi.fn(async () => {})
  function beginCompleteQuit() {
    const token = completeQuitAttempt.captureDocument(window, frame)
    expect(
      completeQuitAttempt.begin(token, window, frame, true, retirement, () => {
        quitting = true
        completeQuitAttempt.beforeQuit(false)
        window.close()
      })
    ).toBe(true)
  }
  function currentRequestId(): number {
    const sends = sender.send.mock.calls.filter(([channel]) => channel === 'window:close-requested')
    return sends.at(-1)?.[1].requestId
  }
  function reply(decision: 'confirm' | 'cancel', id = currentRequestId()) {
    ipc.emit('window:close-request-received', event, id)
    ipc.emit(`window:${decision}-close`, event, id)
  }
  function ordinaryQuit() {
    quitting = true
    completeQuitAttempt.beforeQuit(false)
    window.close()
  }
  function committed() {
    let authority: (() => Promise<void>) | null = null
    completeQuitAttempt.reissueAfterAllClosed(
      () => destroyed,
      () => {
        completeQuitAttempt.beforeQuit(false)
        authority = completeQuitAttempt.consumeCommittedQuit()
      }
    )
    return authority
  }
  return {
    window,
    sender,
    lifecycle,
    beginCompleteQuit,
    currentRequestId,
    reply,
    ordinaryQuit,
    committed,
    retirement
  }
}

describe('Complete Quit actual close lifecycle integration', () => {
  beforeEach(() => completeQuitAttempt.revoke())
  afterEach(() => {
    completeQuitAttempt.revoke()
    ipc.removeAllListeners()
  })

  it('carries the prepared authority only after the exact current frame closes', () => {
    const f = windowFixture()
    try {
      f.beginCompleteQuit()
      expect(f.window.isDestroyed()).toBe(false)
      f.reply('confirm')
      expect(f.window.isDestroyed()).toBe(true)
      expect(f.committed()).toBe(f.retirement)
      expect(f.committed()).toBeNull()
    } finally {
      f.lifecycle.dispose()
    }
  })

  it.each(['cancel', 'competing', 'navigate'] as const)('revokes retirement after %s', (mode) => {
    const f = windowFixture()
    try {
      f.beginCompleteQuit()
      const original = f.currentRequestId()
      if (mode === 'cancel') {
        f.reply('cancel')
        expect(f.window.isDestroyed()).toBe(false)
        f.ordinaryQuit()
        expect(f.currentRequestId()).not.toBe(original)
      } else if (mode === 'competing') {
        f.ordinaryQuit()
        expect(f.currentRequestId()).toBe(original)
      } else {
        f.sender.emit('did-navigate')
        f.reply('confirm', original)
        expect(f.window.isDestroyed()).toBe(false)
        f.ordinaryQuit()
        expect(f.currentRequestId()).not.toBe(original)
      }
      f.reply('confirm')
      expect(f.window.isDestroyed()).toBe(true)
      expect(f.committed()).toBeNull()
    } finally {
      f.lifecycle.dispose()
    }
  })
})
