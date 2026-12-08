import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { observedHostedBrowserBackend } from './orcad-browser-backend-positive-evidence'
import { resolveOrcadBrowserProvider } from './orcad-browser-provider'
import { startOrcadBrowserProvider } from './orcad-browser-startup'
import { OrcadRuntimeLifetime } from './orcad-runtime-lifetime'
import {
  runtimeBrowserUnavailableCause,
  setRuntimeBrowserUnavailableCause
} from '../runtime/browser/installation/runtime-browser-commands-factory'
import { browserUnavailableMessage } from '../../shared/runtime-session-contracts'

const fixture = vi.hoisted(() => ({
  cleanupUncertain: false,
  stopRejectsUndefined: false,
  stopCalls: 0,
  chromiumStarts: 0
}))

vi.mock('./electron-serve-browser-process', () => ({
  ElectronServeBrowserProcess: class {
    async start(): Promise<void> {
      throw new Error('fixture-electron-start-failed')
    }
    async stop(): Promise<void> {
      fixture.stopCalls += 1
      if (fixture.stopRejectsUndefined) {
        throw undefined
      }
    }
    hasHostOwnedCleanup(): boolean {
      return fixture.cleanupUncertain
    }
  }
}))

vi.mock('./external-chromium-browser-process', () => ({
  ExternalChromiumBrowserProcess: class {
    async start(): Promise<void> {
      fixture.chromiumStarts += 1
    }
    async stop(): Promise<void> {}
    isAvailable(): boolean {
      return true
    }
    hasHostOwnedCleanup(): boolean {
      return false
    }
    createCommands(): Record<string, never> {
      return {}
    }
  }
}))

const roots: string[] = []

async function options() {
  const userDataPath = await mkdtemp(join(tmpdir(), 'ash-failed-browser-startup-'))
  roots.push(userDataPath)
  return {
    userDataPath,
    environment: { ORCA_BROWSER_EXECUTABLE: process.execPath },
    resolveInstalledElectronExecutable: async () => '/fixture/electron',
    resolveAgentBrowserBinary: () => process.execPath
  }
}

afterEach(async () => {
  setRuntimeBrowserUnavailableCause(null)
  fixture.cleanupUncertain = false
  fixture.stopRejectsUndefined = false
  fixture.stopCalls = 0
  fixture.chromiumStarts = 0
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('browser failed-start cleanup authority', () => {
  it('preserves cleanup failure over an unexpected notification callback error', async () => {
    fixture.cleanupUncertain = true
    const config = await options()
    await expect(
      resolveOrcadBrowserProvider({
        ...config,
        onUnresolvedStartupCleanup: () => {
          throw new Error('notification-callback-failed')
        }
      })
    ).rejects.toThrow('orcad_browser_cleanup_failed')
    expect(fixture.chromiumStarts).toBe(0)
    expect(runtimeBrowserUnavailableCause().reason).toBe('cleanup_unconfirmed')
    expect(browserUnavailableMessage('cleanup_unconfirmed')).toContain(
      'cleanup of its previous process remains unconfirmed'
    )
  })

  it('does not treat an undefined rejection from cleanup as a safe stop', async () => {
    fixture.stopRejectsUndefined = true
    const owners: { stop(): Promise<void> }[] = []
    const config = await options()
    await expect(
      resolveOrcadBrowserProvider({
        ...config,
        onUnresolvedStartupCleanup: (owner) => owners.push(owner)
      })
    ).rejects.toThrow('orcad_browser_cleanup_failed')
    expect(fixture.chromiumStarts).toBe(0)
    expect(owners).toHaveLength(1)
    fixture.stopRejectsUndefined = false
    await owners[0]!.stop()
    expect(fixture.stopCalls).toBe(2)
  })

  it('does not fall back to Chromium while Electron cleanup is unresolved', async () => {
    fixture.cleanupUncertain = true
    const unresolved: { stop(): Promise<void>; hasHostOwnedCleanup?(): boolean }[] = []
    const config = await options()

    await expect(
      resolveOrcadBrowserProvider({
        ...config,
        onUnresolvedStartupCleanup: (handle) => {
          if (handle) {
            unresolved.push(handle)
          }
        }
      })
    ).rejects.toThrow('orcad_browser_cleanup_failed')

    expect(fixture.chromiumStarts).toBe(0)
    expect(fixture.stopCalls).toBe(1)
    expect(unresolved).toHaveLength(1)
    expect(unresolved[0]?.hasHostOwnedCleanup?.()).toBe(true)

    fixture.cleanupUncertain = false
    await unresolved[0]!.stop()
    expect(unresolved[0]?.hasHostOwnedCleanup?.()).toBe(false)
  })

  it('retains the failed owner for a later explicit stop and clears positive evidence only on confirmation', async () => {
    fixture.cleanupUncertain = true
    const config = await options()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const browser = startOrcadBrowserProvider(config)
    try {
      await browser.ready
      expect(observedHostedBrowserBackend()).toBe(1)
      expect(fixture.chromiumStarts).toBe(0)
      expect(fixture.stopCalls).toBe(1)
      expect(runtimeBrowserUnavailableCause().reason).toBe('cleanup_unconfirmed')
      await expect(browser.stop()).rejects.toThrow('orcad_browser_cleanup_unconfirmed')
      expect(fixture.stopCalls).toBe(2)
      expect(observedHostedBrowserBackend()).toBe(1)

      fixture.cleanupUncertain = false
      await expect(browser.stop()).resolves.toBeUndefined()
      expect(fixture.stopCalls).toBe(3)
      expect(observedHostedBrowserBackend()).toBe(0)
      expect(runtimeBrowserUnavailableCause().reason).not.toBe('cleanup_unconfirmed')
    } finally {
      warning.mockRestore()
    }
  })

  it('retains a superseded startup’s late cleanup without changing its successor’s status', async () => {
    const config = await options()
    const entered = Promise.withResolvers<void>()
    const discovery = Promise.withResolvers<string>()
    fixture.cleanupUncertain = true
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const first = startOrcadBrowserProvider({
      ...config,
      resolveInstalledElectronExecutable: () => {
        entered.resolve()
        return discovery.promise
      }
    })
    await entered.promise
    const second = startOrcadBrowserProvider({
      ...config,
      resolveInstalledElectronExecutable: async () => null,
      environment: {}
    })
    try {
      await second.ready
      expect(observedHostedBrowserBackend()).toBe(0)
      expect(runtimeBrowserUnavailableCause().reason).toBe('unconfigured')
      discovery.resolve('/fixture/electron')
      await first.ready
      expect(fixture.chromiumStarts).toBe(0)
      expect(observedHostedBrowserBackend()).toBe(1)
      expect(runtimeBrowserUnavailableCause().reason).toBe('unconfigured')
      await expect(first.stop()).rejects.toThrow('orcad_browser_cleanup_unconfirmed')
      expect(observedHostedBrowserBackend()).toBe(1)
      fixture.cleanupUncertain = false
      await first.stop()
      expect(fixture.stopCalls).toBe(3)
      expect(observedHostedBrowserBackend()).toBe(0)
      expect(runtimeBrowserUnavailableCause().reason).toBe('unconfigured')
    } finally {
      discovery.resolve('/fixture/electron')
      fixture.cleanupUncertain = false
      await Promise.allSettled([first.stop(), second.stop()])
      warning.mockRestore()
    }
  })

  it('does not release the runtime owner while failed-startup cleanup remains uncertain', async () => {
    fixture.cleanupUncertain = true
    const config = await options()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const release = vi.fn()
    const browser = startOrcadBrowserProvider(config)
    const runtime = new OrcadRuntimeLifetime(release)
    runtime.add(() => browser.stop())
    try {
      await browser.ready
      await expect(runtime.stop()).rejects.toThrow('orcad_browser_cleanup_unconfirmed')
      expect(release).not.toHaveBeenCalled()
      expect(observedHostedBrowserBackend()).toBe(1)
      fixture.cleanupUncertain = false
      await expect(browser.stop()).resolves.toBeUndefined()
      expect(observedHostedBrowserBackend()).toBe(0)
      // The outer stop is memoized after a failure and cannot later claim a
      // clean shutdown merely because a separately retried browser settled.
      await expect(runtime.stop()).rejects.toThrow('orcad_browser_cleanup_unconfirmed')
      expect(release).not.toHaveBeenCalled()
    } finally {
      warning.mockRestore()
    }
  })

  it('preserves configured Chromium fallback when Electron cleanup is confirmed', async () => {
    fixture.cleanupUncertain = false
    const config = await options()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const provider = await resolveOrcadBrowserProvider(config)
      expect(provider?.kind).toBe('chromium')
      expect(fixture.chromiumStarts).toBe(1)
      expect(fixture.stopCalls).toBe(1)
      await provider?.stop()
    } finally {
      warning.mockRestore()
    }
  })
})
