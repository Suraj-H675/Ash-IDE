import { describe, expect, it, vi } from 'vitest'
import type { MessageBoxOptions } from 'electron'
import {
  confirmQuitAndStopAllSessions,
  explainStopAllSessionsUnavailable
} from './quit-and-stop-all-sessions-prompt'
import english from '../../renderer/src/i18n/locales/en.json'

describe('Ash IDE Quit Completely copy', () => {
  it('names Ash IDE while preserving explicit confirmation and safe cancellation', async () => {
    const show = vi.fn(async (_options: MessageBoxOptions) => ({
      response: 1,
      checkboxChecked: false
    }))
    expect(await confirmQuitAndStopAllSessions(show)).toBe(false)
    const options = show.mock.calls[0][0]
    expect(options).toMatchObject({
      message: 'Stop all terminal sessions and quit Ash IDE?',
      detail: english.quitAndStopAllSessions.detail,
      defaultId: 1,
      cancelId: 1,
      buttons: ['Stop Sessions and Quit', 'Cancel']
    })
    expect(options.detail).toContain('Ash IDE reattaches on next launch')
    expect(options.detail).toContain("This can't be undone.")
    show.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    expect(await confirmQuitAndStopAllSessions(show)).toBe(true)
  })

  it('names Ash IDE in refusal and retains the no-stop result', async () => {
    const show = vi.fn(async (_options: MessageBoxOptions) => ({
      response: 0,
      checkboxChecked: false
    }))
    expect(await explainStopAllSessionsUnavailable(show)).toBe(false)
    expect(show.mock.calls[0][0]).toMatchObject({
      message: "Ash IDE can't stop every terminal session right now.",
      detail: english.quitAndStopAllSessions.unavailableDetail
    })
    expect(english.quitAndStopAllSessions.unavailableDetail).toContain('Nothing was stopped.')
    expect(english.quitAndStopAllSessions.failed).toBe(
      "Couldn't stop every terminal session, so Ash IDE stayed open."
    )
    expect(english.menu.quitAndStopAllSessionsTooltip).toContain('Ash IDE reattaches')
  })
})
