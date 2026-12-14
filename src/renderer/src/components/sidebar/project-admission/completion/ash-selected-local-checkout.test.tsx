// @vitest-environment happy-dom

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { inspectGitRepoForRegistrationAsync } from '../../../../../../main/git/repo-detection'
import { addLocalRepoFromPath } from '../../../../../../main/ipc/repos/local-repo-registration'
import type { Store } from '../../../../../../main/persistence/loading-store/store'
import type { RepoSlice } from '@/store/repos/repo-state'
import { makeDetectedResult } from '@/store/slices/worktrees-detected-listing-fixtures'
import { makeWorktree } from '@/store/slices/worktrees-slice-test-fixtures'
import { useAddRepoLocalFolderFlow } from '../dialog/useAddRepoLocalFolderFlow'
import { finishProjectAddWithDefaultCheckout } from './project-added-default-checkout'
import { useCompleteGitRepoAdd } from './use-complete-git-repo-add'

const { getState, activateAndRevealWorktree } = vi.hoisted(() => ({
  getState: vi.fn(),
  activateAndRevealWorktree: vi.fn()
}))
vi.mock('../../../../../../main/workspaces/creation/worktree-root-preparation', () => ({
  prepareLocalWorktreeRootForRepo: vi.fn(() => {
    throw new Error('Expected linked or existing checkout dedup to return before project creation')
  })
}))
vi.mock('../../../../../../main/repository-icons/repo-icon-autodetect', () => ({
  detectRepoIconAndUpstream: vi.fn(() => {
    throw new Error('Expected the fixture to reuse its known project')
  })
}))
vi.mock('../../../../../../main/wsl/filesystem/wsl-unc-access-denied', () => ({
  describeWslUncAccessDenied: vi.fn()
}))
vi.mock('@/store/index', () => ({ useAppStore: { getState } }))
vi.mock('@/lib/worktree-activation', () => ({ activateAndRevealWorktree }))
vi.mock('@/lib/telemetry', () => ({ track: vi.fn() }))
vi.mock('@/lib/onboarding-project-checklist', () => ({
  markOnboardingProjectAdded: vi.fn().mockResolvedValue(undefined)
}))

let root: string
let main: string
let linked: string
let selection: string
let hiddenNested: string
const repo = {
  id: 'test-repo',
  displayName: 'Private test',
  badgeColor: '',
  addedAt: 0,
  path: '',
  kind: 'git'
} as const
const closeModal = vi.fn()
const setHideDefaultBranchWorkspace = vi.fn()
const fetchWorktrees = vi.fn().mockResolvedValue(true)

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', `core.hooksPath=${join(root, 'empty')}`, ...args], {
    cwd,
    encoding: 'utf-8',
    env: {
      HOME: root,
      USERPROFILE: root,
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'no-global.gitconfig'),
      GIT_TEMPLATE_DIR: join(root, 'empty')
    }
  }).trim()
}

function visibleWorktrees() {
  return [
    makeWorktree({
      id: 'main',
      repoId: repo.id,
      path: main,
      isMainWorktree: true,
      hostId: 'local'
    }),
    makeWorktree({ id: 'linked', repoId: repo.id, path: linked, hostId: 'local' })
  ]
}

describe('local Add Project checkout handoff', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ash-add-project-git.')))
    main = join(root, 'main')
    linked = join(root, 'linked')
    selection = join(linked, 'chosen')
    hiddenNested = join(main, 'hidden-linked')
    await mkdir(join(root, 'empty'))
    await mkdir(main)
    git(main, 'init', '-q', '--initial-branch=main')
    git(
      main,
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
    git(main, 'worktree', 'add', '-q', '-b', 'topic', linked)
    await mkdir(selection)
    git(main, 'worktree', 'add', '-q', '-b', 'nested-topic', hiddenNested)
    await mkdir(join(hiddenNested, 'chosen'))
    // Both paths are real checkouts of one project; only the topic checkout owns the chosen folder.
    expect(resolve(git(selection, 'rev-parse', '--show-toplevel'))).toBe(linked)
    expect(resolve(git(selection, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(
      join(main, '.git')
    )
  })

  beforeEach(() => {
    vi.clearAllMocks()
    getState.mockReturnValue({
      worktreesByRepo: { [repo.id]: visibleWorktrees() },
      detectedWorktreesByRepo: {},
      hideDefaultBranchWorkspace: false
    })
  })

  afterEach(cleanup)
  afterAll(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('hands an explicitly selected subfolder to its linked checkout, not main', async () => {
    await finishProjectAddWithDefaultCheckout({
      repoId: repo.id,
      source: 'local_folder_picker',
      selectedPath: selection,
      selectedLocalCheckout: (await inspectGitRepoForRegistrationAsync(selection, true))
        .selectedCheckout,
      executionHostId: 'local',
      closeModal,
      setHideDefaultBranchWorkspace
    })

    expect(closeModal).toHaveBeenCalledOnce()
    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('linked', {
      navigationIntent: 'user-open',
      initialCwd: selection.replaceAll('\\', '/'),
      localCheckoutReopenCwd: {
        worktreeId: 'linked',
        repoId: repo.id,
        worktreePath: linked,
        cwd: selection.replaceAll('\\', '/')
      },
      executionHostId: 'local'
    })
  })

  function renderOrdinaryAdd(activeRuntimeEnvironmentId: string | null, droppedLocalPath = '') {
    const addRepoPath = vi.fn<RepoSlice['addRepoPath']>(async (path, _kind, options) => {
      const fixtureRepo = { ...repo, path: main }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture only allows existing-row dedup; creation dependencies throw before any other Store call.
      const result = await addLocalRepoFromPath({ getRepos: () => [fixtureRepo] } as Store, path)
      if ('error' in result) {
        throw new Error(result.error)
      }
      expect(result.alreadyExisted).toBe(true)
      expect(result.repo).toBe(fixtureRepo)
      expect(result.repo).not.toHaveProperty('selectedCheckout')
      if (result.selectedCheckout) {
        options?.onLocalCheckoutSelection?.(result.selectedCheckout)
      }
      return result.repo
    })
    const { result } = renderHook(() => {
      const onGitRepoReady = useCompleteGitRepoAdd({ closeModal, setHideDefaultBranchWorkspace })
      return useAddRepoLocalFolderFlow({
        isOpen: true,
        droppedLocalPath,
        activeRuntimeEnvironmentId,
        addRepoPath,
        fetchWorktrees,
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
    return { result, addRepoPath }
  }

  it('carries the local folder pick through the ordinary Add Project callbacks', async () => {
    const { result, addRepoPath } = renderOrdinaryAdd(null)

    await act(async () => {
      await result.current.handleAddLocalPath(selection, 'local_folder_picker')
    })

    expect(addRepoPath).toHaveBeenCalledExactlyOnceWith(selection, undefined, {
      runtimeEnvironmentId: null,
      onLocalCheckoutSelection: expect.any(Function)
    })
    expect(fetchWorktrees).toHaveBeenCalledExactlyOnceWith(repo.id, {
      requireAuthoritative: true,
      executionHostId: 'local'
    })
    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('linked', {
      navigationIntent: 'user-open',
      initialCwd: selection.replaceAll('\\', '/'),
      localCheckoutReopenCwd: {
        worktreeId: 'linked',
        repoId: repo.id,
        worktreePath: linked,
        cwd: selection.replaceAll('\\', '/')
      },
      executionHostId: 'local'
    })
  })

  it.each(['ordinary picker', 'explicit folder'] as const)(
    'does not seed a visible main terminal inside a nested hidden checkout (%s)',
    async (route) => {
      const selectedPath = join(hiddenNested, 'chosen')
      expect(resolve(git(selectedPath, 'rev-parse', '--show-toplevel'))).toBe(hiddenNested)
      const rows = visibleWorktrees()
      const detected = makeDetectedResult(repo.id, [
        ...rows,
        makeWorktree({ id: 'hidden-nested', repoId: repo.id, path: hiddenNested, hostId: 'local' })
      ])
      detected.worktrees[2].visible = false
      getState.mockReturnValue({
        worktreesByRepo: { [repo.id]: rows },
        detectedWorktreesByRepo: { [repo.id]: detected },
        hideDefaultBranchWorkspace: false
      })

      if (route === 'ordinary picker') {
        const { result } = renderOrdinaryAdd(null)
        await act(async () => {
          await result.current.handleAddLocalPath(selectedPath, 'local_folder_picker')
        })
      } else {
        await finishProjectAddWithDefaultCheckout({
          repoId: repo.id,
          source: 'local_folder_picker',
          selectedPath,
          selectedLocalCheckout: (await inspectGitRepoForRegistrationAsync(selectedPath, true))
            .selectedCheckout,
          executionHostId: 'local',
          closeModal,
          setHideDefaultBranchWorkspace
        })
      }

      expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('main', {
        navigationIntent: 'user-open',
        executionHostId: 'local'
      })
    }
  )

  it('does not seed main from an ordinary raw folder drop aliased into a hidden checkout', async () => {
    const alias = join(main, 'link-to-hidden')
    await symlink(hiddenNested, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const selectedPath = join(alias, 'chosen')
    expect(resolve(git(selectedPath, 'rev-parse', '--show-toplevel'))).toBe(hiddenNested)
    const rows = visibleWorktrees()
    const detected = makeDetectedResult(repo.id, [
      ...rows,
      makeWorktree({ id: 'hidden-nested', repoId: repo.id, path: hiddenNested, hostId: 'local' })
    ])
    detected.worktrees[2].visible = false
    getState.mockReturnValue({
      worktreesByRepo: { [repo.id]: rows },
      detectedWorktreesByRepo: { [repo.id]: detected },
      hideDefaultBranchWorkspace: false
    })

    const { addRepoPath } = renderOrdinaryAdd(null, selectedPath)
    await waitFor(() => expect(activateAndRevealWorktree).toHaveBeenCalledOnce())
    expect(addRepoPath).toHaveBeenCalledOnce()
    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('main', {
      navigationIntent: 'user-open',
      executionHostId: 'local'
    })
  })

  it('uses Git’s selected physical cwd when a raw folder drop aliases a visible checkout', async () => {
    const alias = join(main, 'link-to-visible')
    await symlink(linked, alias, process.platform === 'win32' ? 'junction' : 'dir')
    renderOrdinaryAdd(null, join(alias, 'chosen'))
    await waitFor(() => expect(activateAndRevealWorktree).toHaveBeenCalledOnce())

    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('linked', {
      navigationIntent: 'user-open',
      initialCwd: selection.replaceAll('\\', '/'),
      localCheckoutReopenCwd: {
        worktreeId: 'linked',
        repoId: repo.id,
        worktreePath: linked,
        cwd: selection.replaceAll('\\', '/')
      },
      executionHostId: 'local'
    })
  })

  it('keeps default workspace when there is no local checkout receipt', async () => {
    await finishProjectAddWithDefaultCheckout({
      repoId: repo.id,
      source: 'local_folder_picker',
      selectedPath: selection,
      executionHostId: 'local',
      closeModal,
      setHideDefaultBranchWorkspace
    })

    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('main', {
      navigationIntent: 'user-open',
      executionHostId: 'local'
    })
  })

  it('preserves the explicit runtime-folder handoff to the runtime cwd', async () => {
    const executionHostId = 'runtime:paired-lab'
    const [mainCheckout] = visibleWorktrees()
    getState.mockReturnValue({
      worktreesByRepo: { [repo.id]: [{ ...mainCheckout, hostId: executionHostId }] },
      detectedWorktreesByRepo: {},
      hideDefaultBranchWorkspace: false
    })
    const selectedPath = join(main, 'chosen')
    await finishProjectAddWithDefaultCheckout({
      repoId: repo.id,
      source: 'runtime_server_path',
      selectedPath,
      executionHostId,
      closeModal,
      setHideDefaultBranchWorkspace
    })
    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('main', {
      navigationIntent: 'user-open',
      initialCwd: selectedPath,
      executionHostId
    })
  })

  it('opens an exact visible linked root without changing the main-workspace visibility toggle', async () => {
    getState.mockReturnValue({
      worktreesByRepo: { [repo.id]: visibleWorktrees() },
      detectedWorktreesByRepo: {},
      hideDefaultBranchWorkspace: true
    })
    await finishProjectAddWithDefaultCheckout({
      repoId: repo.id,
      source: 'local_folder_picker',
      selectedPath: linked,
      selectedLocalCheckout: (await inspectGitRepoForRegistrationAsync(linked, true))
        .selectedCheckout,
      executionHostId: 'local',
      closeModal,
      setHideDefaultBranchWorkspace
    })

    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('linked', {
      navigationIntent: 'user-open',
      executionHostId: 'local'
    })
    expect(setHideDefaultBranchWorkspace).not.toHaveBeenCalled()
  })

  it.each(['archived', 'hidden', 'different host'] as const)(
    'does not elevate a %s checkout based only on the selected path',
    async (kind) => {
      const [mainCheckout, linkedCheckout] = visibleWorktrees()
      const eligible =
        kind === 'hidden'
          ? [mainCheckout]
          : [
              mainCheckout,
              {
                ...linkedCheckout,
                ...(kind === 'archived' ? { isArchived: true } : { hostId: 'runtime:twin' })
              }
            ]
      getState.mockReturnValue({
        worktreesByRepo: { [repo.id]: eligible },
        detectedWorktreesByRepo: {},
        hideDefaultBranchWorkspace: false
      })
      await finishProjectAddWithDefaultCheckout({
        repoId: repo.id,
        source: 'local_folder_picker',
        selectedPath: selection,
        selectedLocalCheckout: (await inspectGitRepoForRegistrationAsync(selection, true))
          .selectedCheckout,
        executionHostId: 'local',
        closeModal,
        setHideDefaultBranchWorkspace
      })

      expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('main', {
        navigationIntent: 'user-open',
        executionHostId: 'local'
      })
    }
  )

  it('does not substitute an NFC-equivalent but different POSIX checkout', async () => {
    const selectedRoot = '/qa/project/to\u0301pic'
    getState.mockReturnValue({
      worktreesByRepo: {
        [repo.id]: [
          ...visibleWorktrees(),
          makeWorktree({
            id: 'other',
            repoId: repo.id,
            path: '/qa/project/tópic',
            hostId: 'local'
          }),
          makeWorktree({ id: 'selected', repoId: repo.id, path: selectedRoot, hostId: 'local' })
        ]
      },
      detectedWorktreesByRepo: {},
      hideDefaultBranchWorkspace: false
    })
    const selectedPath = `${selectedRoot}/nested`
    await finishProjectAddWithDefaultCheckout({
      repoId: repo.id,
      source: 'local_folder_picker',
      selectedPath,
      selectedLocalCheckout: { rootPath: selectedRoot, initialCwd: selectedPath },
      executionHostId: 'local',
      closeModal,
      setHideDefaultBranchWorkspace
    })

    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('selected', {
      navigationIntent: 'user-open',
      initialCwd: selectedPath,
      localCheckoutReopenCwd: {
        worktreeId: 'selected',
        repoId: repo.id,
        worktreePath: selectedRoot,
        cwd: selectedPath
      },
      executionHostId: 'local'
    })
  })

  it('keeps ordinary main-checkout behavior when no explicit folder was provided', async () => {
    await finishProjectAddWithDefaultCheckout({
      repoId: repo.id,
      source: 'project_added_compat',
      executionHostId: 'local',
      closeModal,
      setHideDefaultBranchWorkspace
    })

    expect(activateAndRevealWorktree).toHaveBeenCalledExactlyOnceWith('main', {
      navigationIntent: 'user-open',
      executionHostId: 'local'
    })
  })
})
