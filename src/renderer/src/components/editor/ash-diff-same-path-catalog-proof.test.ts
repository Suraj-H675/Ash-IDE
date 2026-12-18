// @vitest-environment happy-dom

import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { buildHydratedEditorSessionState } from '@/store/slices/editor/actions/hydrated-editor-session-state'
import { hostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import { parseWorktreeList } from '../../../../shared/git/worktrees/git-worktree-porcelain-parser'
import type { Repo } from '../../../../shared/repo-types'
import { readRunWorktreeIdentity } from '../../../../main/git/worktrees/catalog/run-worktree-identity'
import { buildDetectedGitWorktrees } from '../../../../main/ipc/worktrees/listing/ssh-worktree-fallback'
import { pruneMetadataMissingFromAuthoritativeLocalScan } from '../../../../main/ipc/worktrees/listing/authoritative-local-worktree-metadata-pruning'
import { getLocalWorktreeScanGeneration } from '../../../../main/workspaces/catalog/local-worktree-scan-generation'
import { fixture } from '../../../../main/persistence/loading-store/profile-state-delayed-authority-fixture'

vi.mock('../../../../main/telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../../../main/telemetry/cohort-classifier', () => ({
  getCohortAtEmit: () => ({ nth_repo_added: 2 })
}))
vi.mock('../../../../main/ssh/config/ssh-config-parser', () => ({
  loadUserSshConfig: () => ({ hosts: [] }),
  sshConfigHostsToTargets: () => []
}))

const gitFile = promisify(execFile)

it.each([false, true])(
  'does not claim A’s text for an external replacement that has A’s path and baseline (absence scan: %s)',
  async (observeMissing) => {
    const root = await mkdtemp(join(tmpdir(), 'ash-diff-replaced-real-git-'))
    try {
      const primary = join(root, 'primary')
      const checkout = join(root, 'checkout')
      const filePath = join(checkout, 'notes.txt')
      const disk = 'identical disk baseline\n'
      const git = async (...args: string[]) =>
        (
          await gitFile(
            'git',
            [
              '-c',
              'user.name=Synthetic Ash Test',
              '-c',
              'user.email=fixture@example.invalid',
              ...args
            ],
            {
              env: {
                ...process.env,
                HOME: root,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1'
              }
            }
          )
        ).stdout
      const list = async () =>
        parseWorktreeList(await git('-C', primary, 'worktree', 'list', '--porcelain', '-z'), {
          nulDelimited: true
        })
      await git('init', '--quiet', '-b', 'main', primary)
      await writeFile(join(primary, 'notes.txt'), disk)
      await git('-C', primary, 'add', 'notes.txt')
      await git('-C', primary, 'commit', '--quiet', '-m', 'synthetic baseline')
      await git('-C', primary, 'worktree', 'add', '--quiet', '-b', 'checkout-A', checkout)

      const { store, readState } = await fixture()
      const repoInput: Repo = {
        id: 'physical-replacement-repo',
        path: primary,
        displayName: 'Fixture',
        badgeColor: '',
        addedAt: 1,
        kind: 'git',
        externalWorktreeVisibility: 'show'
      }
      store.addRepo(repoInput)
      const repo = store.getRepos().find((candidate) => candidate.id === repoInput.id)!
      const worktreeId = `${repo.id}::${checkout}`
      const rowsA = buildDetectedGitWorktrees(store, repo, await list())
      const a = rowsA.find((row) => row.id === worktreeId)!
      expect(a?.instanceId).toBeTruthy()
      expect(a).toMatchObject({ visible: true, head: expect.any(String) })
      const physicalA = await readRunWorktreeIdentity(primary, checkout)
      expect(physicalA?.stamp).toMatch(/^[0-9a-f]{64}$/)
      const draft = {
        filePath,
        relativePath: 'notes.txt',
        repoId: repo.id,
        worktreeRoot: checkout,
        worktreeInstanceId: a.instanceId!,
        dirtyDraftContent: 'private edit intended only for checkout A\n',
        lastKnownDiskSignature: getDiskBaselineSignature(disk)
      }
      const rows = { [worktreeId]: [draft] }
      store.patchWorkspaceSession({ localUnstagedDiffDraftsByWorktree: rows })
      await store.flushPendingOrThrowAsync()

      await git('-C', primary, 'worktree', 'remove', checkout)
      await expect(lstat(checkout)).rejects.toMatchObject({ code: 'ENOENT' })
      if (observeMissing) {
        const nowMissing = await list()
        expect(nowMissing.some((row) => row.path === checkout)).toBe(false)
        const scan = store.captureNativeLocalWorktreeMetadataScanExpectation(repo)
        expect(scan?.metadata.some((candidate) => candidate.worktreeId === worktreeId)).toBe(true)
        const result = await pruneMetadataMissingFromAuthoritativeLocalScan({
          store,
          repo,
          gitWorktrees: nowMissing,
          scan: scan!,
          scanGeneration: getLocalWorktreeScanGeneration(repo.id)
        })
        expect(result.scanGenerationCurrent).toBe(true)
        expect(result.removedWorktreeIds).toContain(worktreeId)
        expect(result.preservedMetadataCandidateIds.has(worktreeId)).toBe(false)
        store.removeWorkspaceSessionStateForWorktree(
          hostWorktreeTarget({ id: worktreeId, hostId: 'local' })
        )
        await store.flushPendingOrThrowAsync()
        expect(readState().workspaceSession.localUnstagedDiffDraftsByWorktree).toEqual(rows)
      }
      await git('-C', primary, 'worktree', 'add', '--quiet', '-b', 'checkout-B', checkout)
      const physicalB = await readRunWorktreeIdentity(primary, checkout)
      expect(physicalB?.stamp).toMatch(/^[0-9a-f]{64}$/)
      expect(physicalB!.stamp).not.toBe(physicalA!.stamp)
      expect(await readFile(filePath, 'utf8')).toBe(disk)
      const rowsB = buildDetectedGitWorktrees(store, repo, await list())
      const b = rowsB.find((row) => row.id === worktreeId)!
      expect(b).toMatchObject({
        head: a.head,
        path: a.path,
        branch: 'refs/heads/checkout-B'
      })
      if (observeMissing) {
        expect(b.instanceId).not.toBe(a.instanceId)
      } else {
        expect(b.instanceId).toBe(a.instanceId)
      }
      const persisted = readState().workspaceSession
      expect(persisted.localUnstagedDiffDraftsByWorktree).toEqual(rows)
      const fresh = buildHydratedEditorSessionState(
        persisted,
        new Set([worktreeId]),
        worktreeId
      ).state
      expect(fresh.openFiles).toEqual([])
      expect(fresh.editorDrafts).toEqual({})
      expect(fresh.parkedLocalUnstagedDiffDrafts).toEqual(rows)
      // No file operation is authorized by loading a neutral copy.
      expect(await readFile(filePath, 'utf8')).toBe(disk)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
