// @vitest-environment happy-dom

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discardChanges } from '../../../../../../main/git/source-control/discard-changes'
import { gitApi } from '../../../../../../preload/api/git-bridge'
import type { GitStatusEntry } from '../../../../../../shared/git/status/git-status-types'
import { SourceControlDiscardDialog } from './discard-dialog'
import { useSourceControlDiscardConfirmation } from './use-discard-confirmation'
import { useSourceControlEntryMutations } from './use-entry-mutations'

const { invoke, errorToast, git } = vi.hoisted(() => ({
  invoke: vi.fn(),
  errorToast: vi.fn(),
  git: vi.fn()
}))
vi.mock('../../../../../../main/git/runner', () => ({ gitExecFileAsync: git }))
vi.mock('electron', () => ({ ipcRenderer: { invoke } }))
vi.mock('sonner', () => ({ toast: { error: errorToast, dismiss: vi.fn() } }))
vi.mock('@/lib/connection-context', () => ({ getConnectionId: () => null }))

const FILE = 'note.txt'

describe('local Source Control single-file discard confirmation', () => {
  let repo: string
  let indexTracksFile: boolean
  let indexReadFails: boolean

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'ash-discard-intent-'))
    await writeFile(join(repo, FILE), 'synthetic working copy')
    indexTracksFile = false
    indexReadFails = false
    git.mockReset()
    git.mockImplementation(async (args: string[]) => {
      if (args[0] === 'ls-files') {
        if (indexReadFails || (!indexTracksFile && args.includes('--error-unmatch'))) {
          throw new Error('Cannot read an index entry')
        }
        return { stdout: indexTracksFile ? `${FILE}\0` : '', stderr: '' }
      }
      return { stdout: '', stderr: '' }
    })
    errorToast.mockClear()
    invoke.mockReset()
    invoke.mockImplementation(
      async (
        channel: string,
        args: {
          filePath: string
          worktreePath: string
          expectedDisposition?: 'restore-tracked' | 'delete-untracked'
        }
      ) => {
        // Deliver in process; use the real preload and discard selection, not a Git child process.
        expect(channel).toBe('git:discard')
        expect(args.worktreePath).toBe(repo)
        expect(args.filePath).toBe(FILE)
        const options = {
          admissionTier: 'interactive' as const,
          expectedDisposition: args.expectedDisposition
        }
        await discardChanges(repo, args.filePath, options)
      }
    )
    vi.stubGlobal('api', { git: gitApi })
  })

  afterEach(async () => {
    cleanup()
    vi.unstubAllGlobals()
    await rm(repo, { recursive: true, force: true })
  })

  function openConfirmation(entry: GitStatusEntry): {
    confirm: () => void
    refresh: ReturnType<typeof vi.fn>
  } {
    const refresh = vi.fn(async () => {})
    function Harness(): React.JSX.Element {
      const scope = {
        activeRepoTarget: { kind: 'local' as const },
        activeWorktreeId: 'fixture',
        worktreePath: repo,
        refreshActiveGitStatusAfterMutation: refresh
      }
      const mutations = useSourceControlEntryMutations(scope)
      const discard = useSourceControlDiscardConfirmation({
        ...scope,
        grouped: { staged: [], unstaged: [], untracked: [] },
        isExecutingBulk: false,
        setIsExecutingBulk: () => {},
        clearSelection: () => {},
        discardMany: mutations.discardMany,
        discardSingle: mutations.discardSingle
      })
      return (
        <>
          <button onClick={() => discard.requestDiscardEntry(entry)}>Ask confirmation</button>
          <SourceControlDiscardDialog
            pendingDiscard={discard.pendingDiscard}
            onCancel={discard.cancelPendingDiscard}
            onConfirm={discard.confirmPendingDiscard}
          />
        </>
      )
    }

    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask confirmation' }))
    const dialog = screen.getByRole('dialog')
    const deleting = entry.area === 'untracked'
    const name = deleting ? 'Delete' : entry.status === 'deleted' ? 'Restore' : 'Discard'
    const title = deleting
      ? 'Delete "note.txt"?'
      : entry.status === 'deleted'
        ? 'Restore "note.txt"?'
        : 'Discard changes to "note.txt"?'
    expect(within(dialog).getByRole('heading', { name: title })).toBeTruthy()
    return { confirm: () => fireEvent.click(within(dialog).getByRole('button', { name })), refresh }
  }

  async function waitForOutcome(refresh: ReturnType<typeof vi.fn>): Promise<void> {
    await waitFor(() => {
      expect(refresh.mock.calls.length + errorToast.mock.calls.length).toBe(1)
    })
  }

  const modify = { path: FILE, area: 'unstaged', status: 'modified' } as const
  const untracked = { path: FILE, area: 'untracked', status: 'untracked' } as const

  function writes(): string[] {
    return git.mock.calls.map(([args]) => args[0]).filter((verb) => verb !== 'ls-files')
  }

  it('does not switch to deletion when the index entry is removed after Discard is shown', async () => {
    indexTracksFile = true
    const { confirm, refresh } = openConfirmation(modify)
    indexTracksFile = false

    confirm()
    await waitForOutcome(refresh)

    expect(writes()).toEqual([])
    expect(errorToast).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('does not switch to restore when the file becomes staged after Delete is shown', async () => {
    const { confirm, refresh } = openConfirmation(untracked)
    indexTracksFile = true

    confirm()
    await waitForOutcome(refresh)

    expect(writes()).toEqual([])
    expect(errorToast).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('refuses to delete when current index status cannot be read', async () => {
    const { confirm, refresh } = openConfirmation(untracked)
    indexReadFails = true
    confirm()
    await waitForOutcome(refresh)
    expect(writes()).toEqual([])
    expect(errorToast).toHaveBeenCalledOnce()
  })

  it.each([modify, { ...modify, status: 'deleted' }] as const)(
    'restores an index-tracked $status file after confirmation',
    async (entry) => {
      indexTracksFile = true
      const { confirm, refresh } = openConfirmation(entry)
      confirm()
      await waitForOutcome(refresh)
      expect(writes()).toEqual(['restore'])
      expect(errorToast).not.toHaveBeenCalled()
    }
  )

  it('uses the existing literal-path clean when the confirmed file is still untracked', async () => {
    const { confirm, refresh } = openConfirmation(untracked)
    confirm()
    await waitForOutcome(refresh)
    expect(writes()).toEqual(['clean'])
    expect(git.mock.lastCall?.[0]).toEqual(['clean', '-ffdx', '--', ':(literal)note.txt'])
    expect(errorToast).not.toHaveBeenCalled()
  })
})
