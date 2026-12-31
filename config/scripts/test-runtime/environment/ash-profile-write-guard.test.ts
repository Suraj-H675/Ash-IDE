import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  clearInheritedAgentStateEnv,
  protectedRoots,
  takeRealAgentHomeWriteViolations
} from './vitest-real-agent-home-write-guard'

function rootKey(path: string): string {
  const absolute = resolve(path)
  return (process.platform === 'darwin' || process.platform === 'win32'
    ? absolute.toLowerCase()
    : absolute) + sep
}

describe('Ash test home write guard', () => {
  it('protects current and legacy profile roots without blocking unrelated siblings', () => {
    const base = mkdtempSync(join(tmpdir(), 'ash-write-guard-test-'))
    const state = globalThis.orcaRealAgentHomeWriteGuard!
    const previous = state.roots
    try {
      const home = join(base, 'home')
      const appData = join(base, 'appdata')
      const xdg = join(base, 'xdg')
      const ashOverride = join(base, 'ash-override')
      const devOverride = join(base, 'ash-dev-override')
      const syntheticRoots = protectedRoots([home], {
        APPDATA: appData,
        XDG_CONFIG_HOME: xdg,
        ASH_USER_DATA_PATH: ashOverride,
        ASH_DEV_USER_DATA_PATH: devOverride
      })
      state.roots = [...previous, ...syntheticRoots]
      for (const root of [
        join(home, 'AppData', 'Roaming', 'orca'),
        join(home, 'AppData', 'Roaming', 'ash-ide'),
        join(home, 'AppData', 'Roaming', 'ash-ide-dev'),
        join(home, 'Library', 'Application Support', 'ash-ide'),
        join(home, '.config', 'ash-ide-dev'),
        join(appData, 'ash-ide'),
        join(xdg, 'ash-ide-dev'),
        ashOverride,
        devOverride
      ]) {
        expect(state.roots).toContain(rootKey(root))
        expect(() => mkdirSync(root, { recursive: true })).toThrow(/real-agent-home guard/)
        expect(existsSync(root)).toBe(false)
        expect(takeRealAgentHomeWriteViolations()).toHaveLength(1)
      }
      const unrelated = join(appData, 'unrelated')
      mkdirSync(unrelated, { recursive: true })
      expect(existsSync(unrelated)).toBe(true)
    } finally {
      takeRealAgentHomeWriteViolations()
      state.roots = previous
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('clears inherited Ash and legacy paths before fixtures choose their own profile', () => {
    try {
      for (const key of ['ASH_USER_DATA_PATH', 'ASH_DEV_USER_DATA_PATH', 'ORCA_USER_DATA_PATH']) {
        vi.stubEnv(key, join(tmpdir(), 'synthetic-inherited-profile'))
      }
      clearInheritedAgentStateEnv()
      expect(process.env.ASH_USER_DATA_PATH).toBeUndefined()
      expect(process.env.ASH_DEV_USER_DATA_PATH).toBeUndefined()
      expect(process.env.ORCA_USER_DATA_PATH).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
