import { mkdtempSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ActiveViewPreference, getActiveViewPreferenceFile } from './active-view-preference'

const renameControl = vi.hoisted(() => ({
  beforeRename: null as (() => Promise<void>) | null
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await renameControl.beforeRename?.()
      return actual.rename(...args)
    }
  }
})

describe('active-view persistence acknowledgement', () => {
  it('rejects a failed current write after a stale rename changed the on-disk view', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ash-active-view-generation-'))
    const dataFile = join(root, 'orca-data.json')
    const file = getActiveViewPreferenceFile(dataFile)
    writeFileSync(file, JSON.stringify({ activeView: 'terminal' }))
    const preference = new ActiveViewPreference(dataFile, 'terminal')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let attempts = 0
    renameControl.beforeRename = async () => {
      if (++attempts === 1) {
        entered.resolve()
        await release.promise
      } else {
        throw new Error('injected latest rename failure')
      }
    }
    preference.set('activity')
    const pending = preference.flushPendingAsync()
    try {
      await entered.promise
      preference.set('terminal')
      release.resolve()
      await expect(pending).rejects.toThrow('Active-view preference was not persisted')
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ activeView: 'activity' })
      expect(preference.hasPendingPersistenceWork()).toBe(true)

      renameControl.beforeRename = null
      await preference.flushPendingAsync()
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ activeView: 'terminal' })
      expect(preference.hasPendingPersistenceWork()).toBe(false)
    } finally {
      release.resolve()
      await pending.catch(() => {})
      renameControl.beforeRename = null
      log.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a failed strict flush and retries the still-pending preference', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ash-active-view-'))
    const dataFile = join(root, 'orca-data.json')
    const file = getActiveViewPreferenceFile(dataFile)
    const preference = new ActiveViewPreference(dataFile, 'terminal')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // An ordinary directory at the destination makes file replacement fail on Windows and POSIX.
      mkdirSync(file)
      preference.set('activity')
      await expect(preference.flushPendingAsync()).rejects.toThrow()
      expect(preference.hasPendingPersistenceWork()).toBe(true)

      rmdirSync(file)
      await preference.flushPendingAsync()
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ activeView: 'activity' })
      expect(preference.hasPendingPersistenceWork()).toBe(false)
    } finally {
      log.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('settles final quit persistence even when the preference cannot be replaced', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ash-active-view-quit-'))
    const dataFile = join(root, 'orca-data.json')
    const preference = new ActiveViewPreference(dataFile, 'terminal')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mkdirSync(getActiveViewPreferenceFile(dataFile))
      preference.set('activity')
      await expect(preference.flushAsync()).resolves.toBeUndefined()
      expect(preference.hasPendingPersistenceWork()).toBe(true)
      expect(log).toHaveBeenCalled()
    } finally {
      log.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
