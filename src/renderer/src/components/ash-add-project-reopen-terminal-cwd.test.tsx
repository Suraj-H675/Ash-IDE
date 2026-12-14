// @vitest-environment happy-dom

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { makeWorktree, TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'
import type { RepoSlice } from '@/store/repos/repo-state'
import { getDefaultSettings } from '../../../shared/constants'
import { composeWorktreeId } from '../../../shared/worktree/id'
import { addLocalRepoFromPath } from '../../../main/ipc/repos/local-repo-registration'
import type { Store } from '../../../main/persistence/loading-store/store'
import { useAddRepoLocalFolderFlow } from './sidebar/project-admission/dialog/useAddRepoLocalFolderFlow'
import { useCompleteGitRepoAdd } from './sidebar/project-admission/completion/use-complete-git-repo-add'
import { buildSanitizedTabsByWorktree } from '@/lib/workspace-session'
import { waitForWorktreeAgentActivationGateForTests } from '@/lib/worktree-agent-activation-gate'
import {
  clearQueuedInitialCwdAfterFirstPane,
  resolveQueuedInitialCwd
} from './terminal-pane/terminal-pane-lifecycle-primitives'
import { useTerminalKeyboardShortcuts } from './use-terminal-keyboard-shortcuts'
import type { TerminalActivationController } from './use-terminal-activation-actions'

vi.mock('@/lib/telemetry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  track: vi.fn()
}))
vi.mock('@/lib/onboarding-project-checklist', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  markOnboardingProjectAdded: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('../store/terminals/terminal-tab-close-providers', () => ({
  startTerminalTabProviderRetirement: vi.fn()
}))

const noop = () => {}

function mountShortcuts(worktreeId: string) {
  return renderHook<void, string | null>(
    (activeWorktreeId) => {
      const input = {
        activeWorktreeId,
        handleCloseAllFiles: noop,
        handleNewBrowserTab: noop,
        handleNewBrowserTabSplitRight: noop,
        handleNewFile: noop,
        handleNewSimulatorTab: noop,
        handleNewTab: noop,
        keybindings: {},
        mobileEmulatorEnabled: false,
        terminalShortcutPolicy: 'orca-first'
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the mounted shortcut consumes only these listed controller fields.
      useTerminalKeyboardShortcuts(input as unknown as TerminalActivationController)
    },
    { initialProps: worktreeId }
  )
}

describe('reopening the initial terminal from a selected linked checkout', () => {
  afterEach(() => {
    cleanup()
    useAppStore.setState(useAppStore.getInitialState(), true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    'same checkout',
    'changed catalog path',
    'deferred exact checkout',
    'deferred retired checkout',
    'deferred archived checkout'
  ] as const)(
    'only replays the consumed child directory for the exact checkout: %s',
    async (scenario) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'ash-add-reopen-cwd.')))
      try {
        const main = join(root, 'main')
        const linked = join(root, 'linked')
        const child = join(linked, 'chosen')
        const expectedChild = child.replaceAll('\\', '/')
        const empty = join(root, 'empty')
        await mkdir(empty)
        await mkdir(main)
        const git = (...args: string[]) =>
          execFileSync('git', ['-c', `core.hooksPath=${empty}`, ...args], {
            cwd: main,
            encoding: 'utf-8',
            env: {
              HOME: root,
              USERPROFILE: root,
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: join(root, 'no-global.gitconfig'),
              GIT_TEMPLATE_DIR: empty
            }
          })
        git('init', '-q', '--initial-branch=main')
        git(
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-q',
          '--no-gpg-sign',
          '--allow-empty',
          '-m',
          'Fixture'
        )
        git('worktree', 'add', '-q', '-b', 'topic', linked)
        await mkdir(child)

        vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Linux')
        const repo = { ...TEST_REPO, id: 'repo', path: main }
        const mainId = composeWorktreeId(repo.id, main)
        const linkedId = composeWorktreeId(repo.id, linked)
        const rows = [
          makeWorktree({
            id: mainId,
            repoId: repo.id,
            path: main,
            hostId: 'local',
            isMainWorktree: true
          }),
          makeWorktree({ id: linkedId, repoId: repo.id, path: linked, hostId: 'local' })
        ]
        useAppStore.setState({
          repos: [repo],
          worktreesByRepo: { [repo.id]: rows },
          settings: getDefaultSettings(root),
          refreshGitHubForWorktreeIfStale: vi.fn()
        })
        const deferred = scenario.startsWith('deferred')
        const heldInventory = Promise.withResolvers<[]>()
        const listSessions = vi.fn(() => heldInventory.promise)
        if (deferred) {
          useAppStore.setState({
            workspaceSessionReady: true,
            terminalStartupRestorationReady: true
          })
          vi.stubGlobal('api', {
            pty: { listSessions },
            runtime: {
              call: vi
                .fn()
                .mockResolvedValue({ ok: true, result: { worktree: linkedId, tabs: [] } })
            }
          })
        }
        const mainStore = { getRepos: () => [repo] }
        const addRepoPath = vi.fn<RepoSlice['addRepoPath']>(async (path, _kind, options) => {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the exact registered main dedup returns through getRepos only.
          const result = await addLocalRepoFromPath(mainStore as unknown as Store, path)
          if ('error' in result) {
            throw new Error(result.error)
          }
          expect(result.alreadyExisted).toBe(true)
          if (result.selectedCheckout) {
            options?.onLocalCheckoutSelection?.(result.selectedCheckout)
          }
          return result.repo
        })
        const closeModal = vi.fn()
        const setHideDefaultBranchWorkspace = vi.fn()
        const addFlow = renderHook(() => {
          const onGitRepoReady = useCompleteGitRepoAdd({
            closeModal,
            setHideDefaultBranchWorkspace
          })
          return useAddRepoLocalFolderFlow({
            isOpen: true,
            droppedLocalPath: '',
            activeRuntimeEnvironmentId: null,
            addRepoPath,
            fetchWorktrees: vi.fn().mockResolvedValue(true),
            openModal: vi.fn(),
            closeModal,
            scanNestedRepos: vi.fn().mockResolvedValue(null),
            setActiveNestedScanId: vi.fn(),
            setNestedScanInProgress: vi.fn(),
            showNestedRepoReview: vi.fn(),
            onGitRepoReady,
            setIsAdding: vi.fn(),
            setAddProjectBusyLabel: vi.fn()
          })
        })

        await act(async () => {
          await addFlow.result.current.handleAddLocalPath(child, 'local_folder_picker')
        })
        expect(useAppStore.getState().activeWorktreeId).toBe(linkedId)
        expect(useAppStore.getState().activeWorkspaceExecutionHostId).toBe('local')
        if (deferred) {
          const gate = waitForWorktreeAgentActivationGateForTests(linkedId)
          expect(listSessions).toHaveBeenCalledExactlyOnceWith({ connectionId: null })
          expect(useAppStore.getState().tabsByWorktree[linkedId] ?? []).toHaveLength(0)
          if (scenario === 'deferred retired checkout') {
            useAppStore.setState({
              worktreesByRepo: { [repo.id]: rows.filter((row) => row.id !== linkedId) }
            })
          } else if (scenario === 'deferred archived checkout') {
            useAppStore.setState({
              worktreesByRepo: {
                [repo.id]: rows.map((row) =>
                  row.id === linkedId ? { ...row, isArchived: true } : row
                )
              }
            })
          }
          // No navigation occurred, and the uncancelled inventory still legitimately returns empty.
          expect(useAppStore.getState().activeWorktreeId).toBe(linkedId)
          expect(useAppStore.getState().activeWorkspaceExecutionHostId).toBe('local')
          await act(async () => {
            heldInventory.resolve([])
            expect(await gate).toBe('empty')
          })
          if (scenario !== 'deferred exact checkout') {
            expect(useAppStore.getState().tabsByWorktree[linkedId] ?? []).toHaveLength(0)
            expect(useAppStore.getState().pendingInitialCwdByTabId).toEqual({})
            return
          }
        }
        expect(useAppStore.getState().tabsByWorktree[mainId] ?? []).toHaveLength(0)
        const first = useAppStore.getState().tabsByWorktree[linkedId]?.[0]
        if (!first) {
          throw new Error('Add Project did not open the linked terminal')
        }

        // The real first pane resolves and consumes its one-shot directory.
        const firstCwd = resolveQueuedInitialCwd(
          undefined,
          () => useAppStore.getState().consumeTabInitialCwd(first.id),
          first.startupCwd ?? linked
        )
        expect(firstCwd.startupCwd).toBe(expectedChild)
        expect(first.startupCwd).toBeUndefined()
        expect(
          clearQueuedInitialCwdAfterFirstPane(firstCwd.queuedInitialCwd, linked, child)
        ).toEqual({
          queuedInitialCwd: null,
          ptyCwd: linked
        })
        expect(
          buildSanitizedTabsByWorktree(useAppStore.getState().tabsByWorktree)[linkedId]?.[0]
            ?.localCheckoutReopenCwd
        ).toBeUndefined()
        expect(useAppStore.getState().pendingInitialCwdByTabId[first.id]).toBeUndefined()

        const keyboard = mountShortcuts(linkedId)
        act(() => useAppStore.getState().closeTab(first.id, { reason: 'user' }))
        expect(useAppStore.getState().activeWorktreeId).toBeNull()
        keyboard.rerender(null)

        if (scenario === 'changed catalog path') {
          const moved = join(root, 'new-catalog-path')
          act(() =>
            useAppStore.setState({
              worktreesByRepo: {
                [repo.id]: rows.map((row) => (row.id === linkedId ? { ...row, path: moved } : row))
              }
            })
          )
          // An ordinary selected-workspace reopen is still allowed, but not the old directory.
          act(() => useAppStore.getState().setActiveWorktree(linkedId, 'local'))
          act(() => expect(useAppStore.getState().reopenClosedTerminalTab(linkedId)).toBe(true))
          const movedTab = useAppStore.getState().tabsByWorktree[linkedId]?.[0]
          if (!movedTab) {
            throw new Error('No reopened terminal after the catalog moved')
          }
          expect(movedTab.localCheckoutReopenCwd).toBeUndefined()
          expect(useAppStore.getState().pendingInitialCwdByTabId[movedTab.id]).toBeUndefined()
          return
        }

        const event = new KeyboardEvent('keydown', {
          key: 'T',
          code: 'KeyT',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true
        })
        act(() => {
          document.body.dispatchEvent(event)
        })
        expect(event.defaultPrevented).toBe(true)
        expect(useAppStore.getState().activeWorktreeId).toBe(linkedId)
        const reopened = useAppStore.getState().tabsByWorktree[linkedId] ?? []
        expect(reopened).toHaveLength(1)
        expect(reopened[0]?.id).not.toBe(first.id)
        expect(useAppStore.getState().tabsByWorktree[mainId] ?? []).toHaveLength(0)
        const fresh = reopened[0]
        if (!fresh) {
          throw new Error('Welcome did not reopen a terminal')
        }
        const reopenedCwd = resolveQueuedInitialCwd(
          undefined,
          () => useAppStore.getState().consumeTabInitialCwd(fresh.id),
          fresh.startupCwd ?? linked
        )
        expect(reopenedCwd.startupCwd).toBe(expectedChild)
        expect(fresh.startupCwd).toBeUndefined()
        expect(useAppStore.getState().pendingInitialCwdByTabId[fresh.id]).toBeUndefined()
        expect(
          clearQueuedInitialCwdAfterFirstPane(reopenedCwd.queuedInitialCwd, linked, child)
        ).toEqual({
          queuedInitialCwd: null,
          ptyCwd: linked
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )
})
