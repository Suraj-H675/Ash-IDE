import type * as WslPathOwner from '../../../shared/wsl-paths'
import type * as WslAvailabilityTypes from '../../wsl/discovery/wsl-availability'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as MacosTccLoginShell from '../macos-tcc-login-shell'
import type { ShellSpawnParams } from './local-pty-executable-spawn'

const {
  existsSyncMock,
  statSyncMock,
  accessSyncMock,
  mkdirSyncMock,
  writeFileSyncMock,
  spawnMock,
  prepareMacosTccLoginShellMock,
  resolveAgentForegroundProcessMock,
  readWindowsPtyJobProcessIdsMock,
  killWithDescendantSweepMock,
  isWslAvailableAsyncMock,
  wslUncDirectoryExistsAsyncMock,
  createShellPromptReadinessProbeMock
} = vi.hoisted(() => ({
  existsSyncMock: vi.fn(),
  statSyncMock: vi.fn(),
  accessSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  spawnMock: vi.fn(),
  prepareMacosTccLoginShellMock: vi.fn(),
  resolveAgentForegroundProcessMock: vi.fn(),
  readWindowsPtyJobProcessIdsMock: vi.fn(),
  killWithDescendantSweepMock: vi.fn(),
  isWslAvailableAsyncMock: vi.fn(),
  wslUncDirectoryExistsAsyncMock: vi.fn(),
  createShellPromptReadinessProbeMock: vi.fn()
}))

vi.mock('../../../shared/wsl-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof WslPathOwner>()),
  toLinuxPath: (path: string) => path.replace(/^C:\\/i, '/mnt/c/').replace(/\\/g, '/'),
  toWindowsWslPath: (path: string, distro: string) =>
    `\\\\wsl.localhost\\${distro}${path.replace(/\//g, '\\')}`
}))

vi.mock('fs', () => ({
  existsSync: existsSyncMock,
  statSync: statSyncMock,
  accessSync: accessSyncMock,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  chmodSync: vi.fn(),
  renameSync: vi.fn(),
  rmSync: vi.fn(),
  constants: { X_OK: 1 }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/orca-user-data')
  }
}))

vi.mock('node-pty', () => ({
  spawn: spawnMock
}))

// Concurrent first imports can race Vitest mocks and load the real node-pty addon under a mocked platform.
vi.mock('./local-pty-runtime-spawn', async () => {
  const { spawnShellWithFallback } = await import('./local-pty-executable-spawn')
  return {
    loadLocalPtyRuntimeSpawn: async () => (params: Omit<ShellSpawnParams, 'ptySpawn'>) =>
      spawnShellWithFallback({ ...params, ptySpawn: spawnMock })
  }
})

vi.mock('../macos-tcc-login-shell', async (importOriginal) => ({
  ...(await importOriginal<typeof MacosTccLoginShell>()),
  prepareMacosTccLoginShell: prepareMacosTccLoginShellMock
}))

vi.mock('../../pty/process-retirement/pty-descendant-termination', () => ({
  killWithDescendantSweep: killWithDescendantSweepMock
}))

// The fs mock misses executable probes; pin paths here and leave Store-alias coverage to the resolver tests.
const WINDOWS_POWERSHELL_ABS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const PWSH7_ABS = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const CMD_ABS = 'C:\\Windows\\System32\\cmd.exe'
vi.mock('../windows-powershell-executable', () => ({
  resolveWindowsPowerShellExecutablePath: (family: 'pwsh.exe' | 'powershell.exe') =>
    family === 'pwsh.exe' ? PWSH7_ABS : WINDOWS_POWERSHELL_ABS,
  resolveWindowsPowerShellSpawnChain: (family: 'pwsh.exe' | 'powershell.exe') =>
    family === 'pwsh.exe'
      ? [PWSH7_ABS, WINDOWS_POWERSHELL_ABS, CMD_ABS]
      : [WINDOWS_POWERSHELL_ABS, CMD_ABS],
  getWindowsCmdPath: () => CMD_ABS
}))

vi.mock('../agent-foreground-process', () => ({
  resolveAgentForegroundProcessWithAvailability: (...args: unknown[]) =>
    resolveAgentForegroundProcessMock(...args)
}))

vi.mock('../windows-pty-job-membership', () => ({
  readWindowsPtyJobProcessIds: (...args: unknown[]) => readWindowsPtyJobProcessIdsMock(...args),
  isWindowsPtyJobReadable: () => true
}))

vi.mock('../../wsl/filesystem/unc-path-access', () => ({
  parseWslPath: (path: string) => {
    const match = path.match(/^\\\\wsl\.localhost\\([^\\]+)(.*)$/)
    if (!match) {
      return null
    }
    return {
      distro: match[1],
      linuxPath: (match[2] || '').replace(/\\/g, '/') || '/'
    }
  },
  wslUncDirectoryExistsAsync: (...args: unknown[]) => wslUncDirectoryExistsAsyncMock(...args)
}))
vi.mock('../../wsl/discovery/distro-catalog', () => ({
  getDefaultWslDistro: () => 'Ubuntu'
}))

vi.mock('../../wsl/discovery/wsl-availability', async (importOriginal) => ({
  ...(await importOriginal<typeof WslAvailabilityTypes>()),
  isWslAvailableAsync: () => isWslAvailableAsyncMock()
}))

vi.mock('../../pty/shell-startup/shell-prompt-readiness-probe', () => ({
  createShellPromptReadinessProbe: createShellPromptReadinessProbeMock
}))

import type { IPty } from 'node-pty'
import {
  SessionNotFoundError,
  TerminalSessionOwnerUnverifiedError
} from '../../daemon/protocol/daemon-errors'
import { createLocalPtyLaunchPlan, DeferredLocalPtyLaunchPlan } from './local-pty-launch-plan'
import { activateLocalPtySession } from './local-pty-session-activation'
import { LocalPtyProvider } from './local-pty-provider'
import {
  clearPtyState,
  ptyIncarnations,
  ptyShutdownOperations,
  ptyDisposables,
  ptyExitDisposables,
  ptyPhysicalExits,
  startupIngressByPty
} from './local-pty-provider-state'
import {
  applyLocalPtyProviderMockDefaults,
  createLocalPtyMockProcess,
  installLocalPtyProviderEnvSandbox,
  type LocalPtyMockProcess
} from './local-pty-provider-test-harness'

function registeredRead(proc: LocalPtyMockProcess): (bytes: string) => void {
  const callback: unknown = proc.onData.mock.lastCall?.[0]
  expect(callback).toBeTypeOf('function')
  return callback as (bytes: string) => void
}

describe('LocalPtyProvider', () => {
  let provider: LocalPtyProvider
  let mockProc: LocalPtyMockProcess
  let exitCb: ((info: { exitCode: number }) => void) | undefined

  installLocalPtyProviderEnvSandbox()

  beforeEach(() => {
    applyLocalPtyProviderMockDefaults({
      existsSyncMock,
      statSyncMock,
      accessSyncMock,
      mkdirSyncMock,
      writeFileSyncMock,
      prepareMacosTccLoginShellMock,
      resolveAgentForegroundProcessMock,
      readWindowsPtyJobProcessIdsMock,
      killWithDescendantSweepMock,
      isWslAvailableAsyncMock,
      wslUncDirectoryExistsAsyncMock,
      createShellPromptReadinessProbeMock
    })

    exitCb = undefined
    mockProc = createLocalPtyMockProcess({
      get: () => exitCb,
      set: (cb) => {
        exitCb = cb
      }
    })
    spawnMock.mockReturnValue(mockProc)

    provider = new LocalPtyProvider()
  })

  describe('spawn', () => {
    it('refuses a retired owner before resizing its same-ID replacement', async () => {
      const original = await provider.spawn({ cols: 80, rows: 24, sessionId: 'saved-pane' })
      const shutdown = Promise.withResolvers<void>()
      ptyShutdownOperations.set(original.id, {
        proc: provider.getPtyProcess(original.id)!,
        promise: shutdown.promise,
        immediate: true,
        rootSignalled: true
      })
      const attach = {
        sessionId: original.id,
        cols: 112,
        rows: 33,
        attachOnly: true,
        expectedIncarnationIsAuthoritative: true
      }
      const pending = provider.spawn({ ...attach, expectedIncarnationId: original.incarnationId })
      ptyShutdownOperations.delete(original.id)
      clearPtyState(original.id)
      const replacement = { ...mockProc, pid: 24680, resize: vi.fn() }
      spawnMock.mockReturnValueOnce(replacement)
      const current = await provider.spawn({ cols: 80, rows: 24, sessionId: original.id })
      expect(current.incarnationId).not.toBe(original.incarnationId)
      spawnMock.mockClear()
      shutdown.resolve()
      await expect(pending).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
      expect(mockProc.resize).not.toHaveBeenCalled()
      expect(replacement.resize).not.toHaveBeenCalled()
      expect(provider.getPtyProcess(original.id)).toBe(replacement)
      await expect(
        provider.spawn({ ...attach, expectedIncarnationId: current.incarnationId })
      ).resolves.toMatchObject({
        isReattach: true,
        pid: replacement.pid,
        incarnationId: current.incarnationId,
        attachedGrid: { cols: 112, rows: 33 }
      })
      expect(replacement.resize).toHaveBeenCalledExactlyOnceWith(112, 33)
      expect(replacement.kill).not.toHaveBeenCalled()
      expect(spawnMock).not.toHaveBeenCalled()
    })

    it('preserves advisory restore hints and reports no grid if the same owner rejects resize', async () => {
      const session = await provider.spawn({ cols: 80, rows: 24 })
      mockProc.resize.mockImplementationOnce(() => {
        throw new Error('unavailable grid')
      })
      const attached = await provider.spawn({
        sessionId: session.id,
        cols: 112,
        rows: 33,
        attachOnly: true,
        expectedIncarnationId: 'persisted-hint',
        expectedIncarnationIsAuthoritative: false
      })
      expect(attached).toMatchObject({ isReattach: true, incarnationId: session.incarnationId })
      expect(attached.attachedGrid).toBeUndefined()
      expect(mockProc.resize).toHaveBeenCalledExactlyOnceWith(112, 33)
    })

    it('distinguishes an unknown owner from an absent terminal on attach', async () => {
      const session = await provider.spawn({ cols: 80, rows: 24 })
      const attach = {
        sessionId: session.id,
        cols: 120,
        rows: 36,
        attachOnly: true,
        expectedIncarnationIsAuthoritative: true
      }
      spawnMock.mockClear()
      await expect(provider.spawn(attach)).rejects.toBeInstanceOf(
        TerminalSessionOwnerUnverifiedError
      )
      ptyIncarnations.delete(session.id)
      const request = { ...attach, expectedIncarnationId: session.incarnationId }
      await expect(provider.spawn(request)).rejects.toBeInstanceOf(
        TerminalSessionOwnerUnverifiedError
      )
      await expect(
        provider.spawn({ ...request, expectedIncarnationIsAuthoritative: false })
      ).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
      expect(mockProc.resize).not.toHaveBeenCalled()
      clearPtyState(session.id)
      await expect(provider.spawn(request)).rejects.toBeInstanceOf(SessionNotFoundError)
      expect(spawnMock).not.toHaveBeenCalled()
    })

    it('does not label a reattach with a different owner after a synchronous resize', async () => {
      const session = await provider.spawn({ cols: 80, rows: 24 })
      mockProc.resize.mockImplementationOnce(() => clearPtyState(session.id))
      await expect(
        provider.spawn({
          sessionId: session.id,
          cols: 115,
          rows: 32,
          attachOnly: true,
          expectedIncarnationId: session.incarnationId,
          expectedIncarnationIsAuthoritative: true
        })
      ).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
      expect(mockProc.resize).toHaveBeenCalledExactlyOnceWith(115, 32)
    })

    it('does not deliver output from a retired PTY owner to runtime or current listeners', async () => {
      const runtimeData = vi.fn()
      const viewData = vi.fn()
      provider.configure({ onData: runtimeData })
      const unsubscribe = provider.onData(viewData)
      try {
        const session = await provider.spawn({ cols: 80, rows: 24, sessionId: 'shared-terminal' })
        const retiredRead = registeredRead(mockProc)
        retiredRead('before replacement')
        expect(runtimeData).toHaveBeenCalledOnce()
        expect(viewData).toHaveBeenCalledOnce()
        const retiredExit = exitCb!
        clearPtyState(session.id)
        const next = await provider.spawn({ cols: 80, rows: 24, sessionId: session.id })
        expect(next.incarnationId).not.toBe(session.incarnationId)
        retiredExit({ exitCode: 17 })
        retiredRead('late retired output')
        expect(runtimeData).toHaveBeenCalledOnce()
        expect(viewData).toHaveBeenCalledOnce()
        registeredRead(mockProc)('replacement output')
        expect(runtimeData.mock.calls.map(([, bytes]) => bytes)).toEqual([
          'before replacement',
          'replacement output'
        ])
        expect(viewData.mock.calls.map(([chunk]) => chunk.data)).toEqual([
          'before replacement',
          'replacement output'
        ])
      } finally {
        unsubscribe()
      }
    })

    it('rechecks the owner between the configured runtime and viewer delivery', async () => {
      const session = await provider.spawn({ cols: 80, rows: 24 })
      const runtimeData = vi.fn(() => clearPtyState(session.id))
      const viewData = vi.fn()
      provider.configure({ onData: runtimeData })
      const unsubscribe = provider.onData(viewData)
      try {
        registeredRead(mockProc)('retired during dispatch')
        expect(runtimeData).toHaveBeenCalledOnce()
        expect(viewData).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    })

    it('drains the exiting owner’s held output before retiring the local session', async () => {
      const runtimeData = vi.fn()
      provider.configure({ onData: runtimeData })
      await provider.spawn({ cols: 80, rows: 24 })
      registeredRead(mockProc)('\x1b]10;')
      expect(runtimeData).not.toHaveBeenCalled()
      expect(exitCb).toBeTypeOf('function')
      exitCb!({ exitCode: 0 })
      expect(runtimeData.mock.calls.map(([, bytes]) => bytes).join('')).toBe('\x1b]10;')
    })

    it.each([false, true])(
      'finishes a reentrant exit in output order without giving its tail to a replacement (replace=%s)',
      async (replace) => {
        const log: string[] = []
        const spawn = { cols: 80, rows: 24, sessionId: 'draining-terminal' }
        const plan = createLocalPtyLaunchPlan(spawn, () => ({}))
        if (plan instanceof DeferredLocalPtyLaunchPlan) {
          throw new Error('expected the synchronous Linux launch plan')
        }
        const replacement = createLocalPtyMockProcess({ get: () => undefined, set: () => {} })
        provider.configure({
          onData: (_id, bytes) => {
            log.push(`runtime:${bytes}`)
            if (bytes === 'prefix') {
              exitCb!({ exitCode: 0 })
              if (replace) {
                activateLocalPtySession({
                  id: spawn.sessionId,
                  incarnationId: 'replacement',
                  spawn,
                  plan,
                  env: {},
                  getOptions: () => ({ onData: (_id, chunk) => log.push(`next:${chunk}`) }),
                  proc: replacement as unknown as IPty,
                  reportsChildExitStatus: true,
                  spawnedWslDistro: undefined
                })
              }
            }
          },
          onExit: () => log.push('exit')
        })
        const stop = provider.onData(({ data }) => log.push(`view:${data}`))
        try {
          await provider.spawn(spawn)
          const read = registeredRead(mockProc)
          read('prefix\x1b]10;')
          read('late')
          if (replace) {
            registeredRead(replacement)('fresh')
            expect(log).toEqual(['runtime:prefix', 'exit', 'next:fresh', 'view:fresh'])
            expect(provider.getPtyProcess(spawn.sessionId)).toBe(replacement)
            expect(startupIngressByPty.has(spawn.sessionId)).toBe(true)
          } else {
            expect(log).toEqual([
              'runtime:prefix',
              'view:prefix',
              'runtime:\x1b]10;',
              'view:\x1b]10;',
              'exit'
            ])
            expect(startupIngressByPty.has(spawn.sessionId)).toBe(false)
          }
        } finally {
          stop()
        }
      }
    )

    it.each([false, true])(
      'completes a queued exit once and preserves its first reader error (exit listener throws=%s)',
      async (throwsOnExit) => {
        const original = new Error('test viewer failed')
        const destroy = vi.fn()
        Object.assign(mockProc, { destroy })
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const onExit = vi.fn(() => {
          if (throwsOnExit) {
            throw new Error('later test failure')
          }
        })
        const onLocalPtyExit = vi.fn()
        provider.configure({ onData: () => exitCb?.({ exitCode: 19 }), onExit })
        const stop = provider.onData(() => {
          throw original
        })
        try {
          const session = await provider.spawn({ cols: 80, rows: 24, onLocalPtyExit })
          const read = registeredRead(mockProc)
          const repeatExit = exitCb!
          let caught: unknown
          try {
            read('prefix\x1b]10;')
          } catch (error) {
            caught = error
          }
          expect(caught).toBe(original)
          expect(startupIngressByPty.has(session.id)).toBe(false)
          repeatExit({ exitCode: 19 })
          read('late')
          expect(warning).toHaveBeenCalledTimes(throwsOnExit ? 1 : 0)
          expect(destroy).toHaveBeenCalledOnce()
          expect(onExit).toHaveBeenCalledOnce()
          expect(onLocalPtyExit.mock.calls).toEqual([[session.id, session.incarnationId]])
        } finally {
          stop()
          warning.mockRestore()
        }
      }
    )

    it.each([new Error('test held-tail viewer failed'), undefined])(
      'preserves a held-output error when physical exit notification also fails (first=%s)',
      async (firstError) => {
        const destroy = vi.fn()
        Object.assign(mockProc, { destroy })
        const onExit = vi.fn(() => {
          throw new Error('later exit notification failed')
        })
        const onLocalPtyExit = vi.fn()
        provider.configure({ onExit })
        const seen: string[] = []
        const stop = provider.onData(({ data }) => {
          seen.push(data)
          throw firstError
        })
        try {
          const session = await provider.spawn({ cols: 80, rows: 24, onLocalPtyExit })
          const read = registeredRead(mockProc)
          const exit = exitCb!
          read('\x1b]10;')
          expect(seen).toEqual([])
          let caught: unknown = Symbol('did not throw')
          try {
            exit({ exitCode: 11 })
          } catch (error) {
            caught = error
          }
          expect(caught).toBe(firstError)
          exit({ exitCode: 11 })
          read('late')
          expect(seen).toEqual(['\x1b]10;'])
          expect(startupIngressByPty.has(session.id)).toBe(false)
          expect(destroy).toHaveBeenCalledOnce()
          expect(onLocalPtyExit.mock.calls).toEqual([[session.id, session.incarnationId]])
          expect(onExit).toHaveBeenCalledOnce()
        } finally {
          stop()
        }
      }
    )

    it('retires buffered output and synchronous Bun exit before replying to spawn', async () => {
      const disposeData = vi.fn()
      const disposeExit = vi.fn()
      const onExit = vi.fn()
      provider.configure({ onExit })
      mockProc.onData.mockImplementation((listener: (data: string) => void) => {
        listener('last output')
        return { dispose: disposeData }
      })
      mockProc.onExit.mockImplementation((listener: (event: { exitCode: number }) => void) => {
        listener({ exitCode: 17 })
        return { dispose: disposeExit }
      })
      const result = await provider.spawn({
        cols: 80,
        rows: 24,
        sessionId: 'already-exited-bun-shell',
        command: 'must-not-run'
      })
      expect(result.exitedBeforeSpawnReply).toBe(true)
      expect(provider.getPtyProcess(result.id)).toBeUndefined()
      for (const map of [
        ptyDisposables,
        ptyExitDisposables,
        ptyPhysicalExits,
        startupIngressByPty
      ]) {
        expect(map.has(result.id)).toBe(false)
      }
      expect(disposeData).toHaveBeenCalledOnce()
      expect(disposeExit).toHaveBeenCalledOnce()
      expect(onExit).toHaveBeenCalledOnce()
      await Promise.resolve()
      expect(mockProc.write).not.toHaveBeenCalled()
    })

    // Hook/trust setup makes env build a long pre-spawn await; shutdown must cancel during it (#16441).
    it('does not spawn after shutdown cancels a pending spawn during the env build', async () => {
      spawnMock.mockClear()
      let finishEnvBuild!: (env: Record<string, string>) => void
      const buildSpawnEnv = vi.fn(
        (_id: string, baseEnv: Record<string, string>) =>
          new Promise<Record<string, string>>((resolve) => {
            finishEnvBuild = () => resolve(baseEnv)
          })
      )
      const envProvider = new LocalPtyProvider({ buildSpawnEnv })

      const spawn = envProvider.spawn({ cols: 80, rows: 24, sessionId: 'env-build-session' })
      const canceledSpawn = expect(spawn).rejects.toThrow('PTY spawn canceled: env-build-session')
      await vi.waitFor(() => expect(buildSpawnEnv).toHaveBeenCalledOnce())

      await envProvider.shutdown('env-build-session', { immediate: true })
      finishEnvBuild({})
      await canceledSpawn
      expect(spawnMock).not.toHaveBeenCalled()
    })

    it.each([1, 2])(
      'keeps cancellation registered across %i environment-resume microtasks',
      async (microtasks) => {
        spawnMock.mockClear()
        let finishEnvBuild!: () => void
        const envProvider = new LocalPtyProvider({
          buildSpawnEnv: (_id, baseEnv) =>
            new Promise<Record<string, string>>((resolve) => {
              finishEnvBuild = () => resolve(baseEnv)
            })
        })
        const spawn = envProvider.spawn({
          cols: 80,
          rows: 24,
          sessionId: 'resolved-env-build-session'
        })
        const canceledSpawn = expect(spawn).rejects.toThrow(
          'PTY spawn canceled: resolved-env-build-session'
        )
        await vi.waitFor(() => expect(finishEnvBuild).toBeTypeOf('function'))

        finishEnvBuild()
        const shutdown = new Promise<void>((resolve, reject) => {
          const shutdown = () => {
            envProvider
              .shutdown('resolved-env-build-session', { immediate: true })
              .then(resolve, reject)
          }
          queueMicrotask(() => (microtasks === 1 ? shutdown() : queueMicrotask(shutdown)))
        })

        await shutdown
        await canceledSpawn
        expect(spawnMock).not.toHaveBeenCalled()
      }
    )

    it('coalesces a concurrent same-session-id spawn before launching a redundant shell (F3)', async () => {
      spawnMock.mockClear()
      const procA = { ...mockProc, pid: 1001 }
      spawnMock.mockReturnValueOnce(procA)

      // Park both spawns past the existence check to race same-id registration.
      let releasePreflight!: () => void
      prepareMacosTccLoginShellMock.mockReturnValue(
        new Promise<void>((resolve) => {
          releasePreflight = resolve
        })
      )

      const spawnA = provider.spawn({ cols: 80, rows: 24, sessionId: 'race-session' })
      const spawnB = provider.spawn({ cols: 132, rows: 44, sessionId: 'race-session' })
      await vi.waitFor(() => expect(prepareMacosTccLoginShellMock).toHaveBeenCalledTimes(2))
      releasePreflight()

      const [a, b] = await Promise.all([spawnA, spawnB])
      expect(a.isReattach).toBeUndefined()
      expect(b.isReattach).toBe(true)
      expect(b.pid).toBe(procA.pid)
      expect(provider.getPtyProcess('race-session')).toBe(procA)
      expect(spawnMock).toHaveBeenCalledOnce()
      expect(procA.resize).toHaveBeenCalledWith(132, 44)
    })
  })
})
