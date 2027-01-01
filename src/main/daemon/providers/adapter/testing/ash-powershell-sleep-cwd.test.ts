import '../../../pty-subprocess/testing/mock-descendant-sweep'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getPowerShellOsc133Bootstrap } from '../../../../pty/shell-startup/powershell-osc133-bootstrap'
import { encodePowerShellCommand } from '../../../../../shared/powershell-command-encoding'
import { TerminalOscCwdTitleScanner } from '../../../emulation/terminal-osc-cwd-title-scanner'
import { getHistorySessionDirName } from '../../../history/storage/history-paths'
import { DaemonPtyAdapter } from '../daemon-pty-adapter'
import { createMockSubprocess, startDaemonAdapterHarness } from './daemon-pty-adapter-test-harness'

const powershells = [
  join(
    process.env.SystemRoot ?? 'C:\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  ),
  join(process.env.ProgramFiles ?? 'C:\Program Files', 'PowerShell', '7', 'pwsh.exe')
]

function capturePrompts(shell: string, root: string, nested: string): string {
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    COMSPEC: process.env.COMSPEC,
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    TEMP: root,
    TMP: root,
    CODEX_HOME: join(root, 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    XDG_CONFIG_HOME: join(root, 'config'),
    QA_NESTED: nested
  }
  const script = [
    'function Global:prompt { "QA_PROMPT" }',
    getPowerShellOsc133Bootstrap(),
    'Set-Location -LiteralPath $env:QA_NESTED -ErrorAction Stop',
    '$global:LASTEXITCODE = 37',
    '[Console]::Write((prompt))',
    '[Console]::Write("QA_LAST_EXIT=$global:LASTEXITCODE")',
    'Write-Error "fixture failure" -ErrorAction Ignore',
    '[Console]::Write((prompt))',
    'Set-Location Env: -ErrorAction Stop',
    '[Console]::Write("QA_NON_FILESYSTEM_START")',
    '[Console]::Write((prompt))'
  ].join('\n')
  return execFileSync(
    shell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePowerShellCommand(script)
    ],
    { cwd: root, env, encoding: 'utf8', timeout: 10_000, windowsHide: true }
  )
}

describe.runIf(process.platform === 'win32')('native PowerShell Sleep cwd', () => {
  for (const shell of powershells) {
    it.runIf(existsSync(shell))(
      `reports an escaped filesystem cwd and restores it through actual daemon history (${win32.basename(shell)})`,
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'ash-powershell-sleep-cwd-'))
        const nested = join(root, 'nested space%20# café', 'child')
        mkdirSync(nested, { recursive: true })
        let adapter: DaemonPtyAdapter | undefined
        let harness: Awaited<ReturnType<typeof startDaemonAdapterHarness>> | undefined
        try {
          const output = capturePrompts(shell, root, nested)
          const [filesystem, nonFilesystem] = output.split('QA_NON_FILESYSTEM_START')
          expect(nonFilesystem).toBeDefined()
          expect(filesystem).toContain('\x1b]133;A\x07QA_PROMPT\x1b]133;B\x07')
          expect(filesystem).toContain('\x1b]133;D;1\x07')
          expect(filesystem).toContain('QA_LAST_EXIT=37')
          expect(nonFilesystem).toContain('QA_PROMPT')
          expect(nonFilesystem).not.toContain('\x1b]7;')
          const osc7 = [...filesystem.matchAll(/\x1b\]7;([^\x07]+)\x07/g)]
          expect(osc7).toHaveLength(2)
          for (const marker of osc7) {
            expect(marker[1]).toContain('nested%20space%2520%23%20caf%C3%A9/child')
          }
          const scanner = new TerminalOscCwdTitleScanner({ pathFlavor: 'win32' })
          scanner.scan(output)
          expect(win32.normalize(scanner.cwd!)).toBe(win32.normalize(nested))

          let subprocess: ReturnType<typeof createMockSubprocess>
          const spawnedCwds: (string | undefined)[] = []
          harness = await startDaemonAdapterHarness((opts) => {
            spawnedCwds.push(opts.cwd)
            subprocess = createMockSubprocess()
            return subprocess
          })
          const historyPath = join(harness.dir, 'history')
          adapter = new DaemonPtyAdapter({
            socketPath: harness.socketPath,
            tokenPath: harness.tokenPath,
            historyPath
          })
          const sessionId = 'synthetic-workspace@@powershell-cwd'
          await adapter.spawn({ cols: 80, rows: 24, cwd: root, sessionId })
          subprocess!._simulateData('LATEST_SLEEP_MARKER\r\n' + filesystem)
          await adapter.shutdown(sessionId, { immediate: true, keepHistory: true })
          const checkpoint = JSON.parse(
            readFileSync(
              join(historyPath, getHistorySessionDirName(sessionId), 'checkpoint.json'),
              'utf8'
            )
          )
          expect(win32.normalize(checkpoint.cwd)).toBe(win32.normalize(nested))
          expect(checkpoint.snapshotAnsi).toContain('LATEST_SLEEP_MARKER')
          const restored = await adapter.spawn({ cols: 80, rows: 24, cwd: root, sessionId })
          expect(win32.normalize(spawnedCwds.at(-1)!)).toBe(win32.normalize(nested))
          expect(restored.coldRestore?.scrollback).toContain('LATEST_SLEEP_MARKER')
        } finally {
          adapter?.dispose()
          if (harness) {
            harness.adapter.dispose()
            await harness.server.shutdown()
            rmSync(harness.dir, { recursive: true, force: true })
          }
          rmSync(root, { recursive: true, force: true })
        }
      }
    )
  }
})
