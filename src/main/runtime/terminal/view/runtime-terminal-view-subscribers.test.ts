import { describe, expect, it, vi } from 'vitest'
import { RuntimeTerminalViewSubscribers } from './runtime-terminal-view-subscribers'

function setup() {
  const notifyPresenceChanged = vi.fn()
  const subscribers = new RuntimeTerminalViewSubscribers({
    notifyPresenceChanged,
    hasMobileSubscribers: () => false,
    ensureProviderAttach: () => {}
  })
  return { subscribers, notifyPresenceChanged }
}

describe('raw terminal view subscriptions', () => {
  it('ignores a late release after the PTY was cleared and a new preview subscribed', () => {
    const { subscribers, notifyPresenceChanged } = setup()
    const releaseOld = subscribers.registerRaw('pty')
    subscribers.clearSubscribers('pty')
    expect(subscribers.hasRaw('pty')).toBe(false)

    const releaseNew = subscribers.registerRaw('pty')
    notifyPresenceChanged.mockClear()
    releaseOld()
    expect(subscribers.hasRaw('pty')).toBe(true)
    expect(notifyPresenceChanged).not.toHaveBeenCalled()

    releaseNew()
    expect(subscribers.hasRaw('pty')).toBe(false)
    expect(notifyPresenceChanged).toHaveBeenCalledExactlyOnceWith('pty')
  })

  it('keeps simultaneous raw observers independent, including repeated releases', () => {
    const { subscribers, notifyPresenceChanged } = setup()
    const releaseFirst = subscribers.registerRaw('left')
    const releaseSecond = subscribers.registerRaw('left')
    const releaseOther = subscribers.registerRaw('right')
    notifyPresenceChanged.mockClear()

    releaseFirst()
    releaseFirst()
    expect(subscribers.hasRaw('left')).toBe(true)
    expect(notifyPresenceChanged).toHaveBeenCalledExactlyOnceWith('left')
    releaseSecond()
    expect(subscribers.hasRaw('left')).toBe(false)
    expect(subscribers.hasRaw('right')).toBe(true)
    releaseOther()
    expect(subscribers.hasRaw('right')).toBe(false)
  })

  it('leaves other PTYs alone and does not report a release for an already cleared PTY', () => {
    const { subscribers, notifyPresenceChanged } = setup()
    const releaseOld = subscribers.registerRaw('left')
    const releaseOther = subscribers.registerRaw('right')
    subscribers.clearSubscribers('left')
    notifyPresenceChanged.mockClear()
    releaseOld()
    expect(notifyPresenceChanged).not.toHaveBeenCalled()
    expect(subscribers.hasRaw('left')).toBe(false)
    expect(subscribers.hasRaw('right')).toBe(true)
    releaseOther()
    expect(subscribers.hasRaw('right')).toBe(false)
  })
})
