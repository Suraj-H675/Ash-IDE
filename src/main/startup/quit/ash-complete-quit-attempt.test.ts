import { describe, expect, it, vi } from 'vitest'
import { CompleteQuitAttempt } from './complete-quit-attempt'

function startAttempt() {
  const attempt = new CompleteQuitAttempt<string>()
  const window = {}
  const frame = {}
  const token = attempt.captureDocument(window, frame)
  const start = () =>
    attempt.begin(token, window, frame, true, 'retirement', () => {
      attempt.beforeQuit(false)
      attempt.requestClose(window, frame, 1)
    })
  const acceptClose = () => {
    attempt.confirmClose(window, frame, 1)
    attempt.allowConfirmedClose(window)
    attempt.windowClosed(window)
  }
  const finish = (eligible = true) => {
    const committed = vi.fn()
    attempt.reissueAfterAllClosed(
      () => eligible,
      () => {
        attempt.beforeQuit(false)
        committed(attempt.consumeCommittedQuit())
        committed(attempt.consumeCommittedQuit())
      }
    )
    return committed.mock.calls.map(([value]) => value)
  }
  return { attempt, window, frame, token, start, acceptClose, finish }
}

describe('exact committed Complete Quit attempt', () => {
  it('authorizes only the correlated synchronous committed reissue once', () => {
    const { attempt, start, acceptClose, finish } = startAttempt()
    expect(start()).toBe(true)
    expect(attempt.consumeCommittedQuit()).toBeNull()
    acceptClose()
    expect(attempt.consumeCommittedQuit()).toBeNull()
    expect(finish()).toEqual(['retirement', null])
  })

  it.each(['veto', 'navigation', 'competing before-quit', 'gone', 'other request'] as const)(
    'revokes the original capability after %s, even with a matching stale reply',
    (reason) => {
      const { attempt, window, frame, start, acceptClose, finish } = startAttempt()
      start()
      if (reason === 'competing before-quit') {
        attempt.beforeQuit(false)
      } else if (reason === 'other request') {
        attempt.requestClose(window, frame, 2)
      } else {
        attempt.revoke()
      }
      acceptClose()
      expect(finish()).toEqual([null, null])
    }
  )

  it('refuses an invalidated document after the awaited census', () => {
    const { attempt, token, window, frame, finish } = startAttempt()
    attempt.revoke()
    const quit = vi.fn()
    expect(attempt.begin(token, window, frame, true, 'retirement', quit)).toBe(false)
    expect(quit).not.toHaveBeenCalled()
    expect(finish()).toEqual([null, null])
  })

  it('refuses a replaced frame, ineligible window set, or an existing pending close', () => {
    const { attempt, token, window, frame, finish } = startAttempt()
    expect(attempt.begin(token, window, {}, true, 'retirement', vi.fn())).toBe(false)
    expect(attempt.begin(token, window, frame, false, 'retirement', vi.fn())).toBe(false)
    // A preexisting close reuses an old request and therefore creates no request in the scope.
    expect(
      attempt.begin(token, window, frame, true, 'retirement', () => attempt.beforeQuit(false))
    ).toBe(true)
    attempt.confirmClose(window, frame, 1)
    attempt.allowConfirmedClose(window)
    attempt.windowClosed(window)
    expect(finish()).toEqual([null, null])
  })

  it('does not authorize an unconfirmed, wrong-frame, or different-window close', () => {
    const { attempt, window, start, finish } = startAttempt()
    start()
    attempt.confirmClose(window, {}, 1)
    attempt.allowConfirmedClose(window)
    attempt.windowClosed({})
    expect(finish()).toEqual([null, null])
    expect(attempt.consumeCommittedQuit()).toBeNull()
  })

  it('does not authorize a deferred will-quit or ambiguous window set', () => {
    const first = startAttempt()
    first.start()
    first.acceptClose()
    first.attempt.reissueAfterAllClosed(
      () => true,
      () => first.attempt.beforeQuit(false)
    )
    expect(first.attempt.consumeCommittedQuit()).toBeNull()
    const second = startAttempt()
    second.start()
    second.acceptClose()
    expect(second.finish(false)).toEqual([null, null])
  })
})
