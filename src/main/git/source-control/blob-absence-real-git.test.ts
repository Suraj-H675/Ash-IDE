import fs, { rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runProcess } from '@orca/process-host'
import * as gitBlobRead from './git-blob-read'
import { readGitBlobAtIndexPath, readGitBlobAtOidPath } from './git-blob-read'
import { getCommitDiff } from './commit-diff'
import { getDiff } from './file-diff'
import { MAX_GIT_SHOW_BYTES } from './git-show-max-bytes'
import { invalidateGitReadCaches, settledDiffCache } from './git-read-cache-invalidation'
import { readWorktreeDiffStamp } from './worktree-diff-stamp'

function gitInit(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' })
}

function gitCommit(dir: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', message, '--allow-empty'], { cwd: dir, stdio: 'pipe' })
}

describe('real Git missing paths and failed blob reads', () => {
  let repo: string

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'orca-real-git-'))
    gitInit(repo)
    invalidateGitReadCaches()
  })

  afterEach(async () => {
    invalidateGitReadCaches()
    await rm(repo, { recursive: true, force: true })
  })

  async function git(args: string[], input?: string): Promise<string> {
    const result = await runProcess({ program: 'git', args, cwd: repo, input })
    expect(result.code, result.stderr).toBe(0)
    return result.stdout
  }

  function diff(staged = false): Promise<unknown> {
    return getDiff(repo, 'file.txt', staged)
  }

  function fresh(): ReturnType<typeof getDiff> {
    return getDiff(repo, 'file.txt', false, false, { freshWorkingTree: true })
  }

  it('does not substitute HEAD for a corrupt index blob', async () => {
    await writeFile(path.join(repo, 'file.txt'), 'committed\n')
    gitCommit(repo, 'initial')
    await writeFile(path.join(repo, 'file.txt'), 'staged\n')
    await git(['add', 'file.txt'])
    const oid = (await git(['rev-parse', ':file.txt'])).trim()
    await writeFile(path.join(repo, 'file.txt'), 'working\n')
    const old = new Date(Date.now() - 10_000)
    await Promise.all(
      ['.git/index', 'file.txt'].map((file) => utimes(path.join(repo, file), old, old))
    )
    const before = await readWorktreeDiffStamp(repo, 'file.txt', true)
    await unlink(path.join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2)))
    expect(await readGitBlobAtIndexPath(repo, 'file.txt')).toMatchObject({
      exists: false,
      failed: true
    })

    expect(await diff()).toMatchObject({ originalContent: '', modifiedContent: 'working\n' })
    expect(await fresh()).not.toHaveProperty('verifiedWorkingTreeTextPath')
    expect(settledDiffCache.stats().entries).toBe(0)
    await git(['hash-object', '-w', '--stdin'], 'staged\n')
    const after = await readWorktreeDiffStamp(repo, 'file.txt', true)
    expect(after?.value).toBe(before?.value)

    expect(await diff()).toMatchObject({
      originalContent: 'staged\n',
      modifiedContent: 'working\n'
    })
    expect(await fresh()).toMatchObject({
      verifiedWorkingTreeTextPath: path.join(repo, 'file.txt')
    })
    expect(settledDiffCache.stats().entries).toBe(1)
  })

  it('attests only real lossless working-tree text, not a missing or invalid file', async () => {
    const file = path.join(repo, 'file.txt')
    await writeFile(file, 'committed\n')
    gitCommit(repo, 'initial')

    await writeFile(file, '')
    expect(await fresh()).toMatchObject({
      kind: 'text',
      modifiedContent: '',
      verifiedWorkingTreeTextPath: file
    })

    expect(await diff()).not.toHaveProperty('verifiedWorkingTreeTextPath')

    await unlink(file)
    expect(await fresh()).toMatchObject({ kind: 'text', modifiedContent: '' })
    expect(await fresh()).not.toHaveProperty('verifiedWorkingTreeTextPath')

    await writeFile(file, Buffer.from([0x61, 0xff]))
    expect(await fresh()).toMatchObject({ kind: 'text' })
    expect(await fresh()).not.toHaveProperty('verifiedWorkingTreeTextPath')
    expect(await diff(true)).not.toHaveProperty('verifiedWorkingTreeTextPath')
  })

  it('refuses a fresh file that grows beyond the byte cap after the initial stat', async () => {
    const file = path.join(repo, 'file.txt')
    await writeFile(file, 'initial\n')
    gitCommit(repo, 'initial')
    const stat = fs.stat
    const spy = vi.spyOn(fs, 'stat').mockImplementation(async (candidate, options) => {
      const snapshot = await stat(candidate, options)
      if (candidate === file && snapshot.size < MAX_GIT_SHOW_BYTES) {
        // Three-byte characters can fit the renderer's character cap but exceed the Git byte cap.
        await writeFile(file, '界'.repeat(Math.floor(MAX_GIT_SHOW_BYTES / 3) + 1))
      }
      return snapshot
    })
    syncBuiltinESMExports()
    try {
      const result = await fresh()
      expect(spy.mock.calls.some(([p]) => p === file)).toBe(true)
      expect(result).toMatchObject({ kind: 'binary', tooLarge: true })
      expect(result).not.toHaveProperty('verifiedWorkingTreeTextPath')
    } finally {
      spy.mockRestore()
      syncBuiltinESMExports()
    }
  })

  it('does not let an explicit Reload join an older host Git read', async () => {
    const file = path.join(repo, 'file.txt')
    await writeFile(file, 'initial\n')
    gitCommit(repo, 'initial')
    await writeFile(file, 'earlier\n')

    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const read = gitBlobRead.readWorkingTreeFile
    const spy = vi
      .spyOn(gitBlobRead, 'readWorkingTreeFile')
      .mockImplementation(async (filePath, verifyLossless) => {
        const result = await read(filePath, verifyLossless)
        if (!verifyLossless) {
          held.resolve()
          await release.promise
        }
        return result
      })
    const earlier = getDiff(repo, 'file.txt', false)
    try {
      await held.promise
      await writeFile(file, 'latest\n')
      const current = fresh()
      await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(file, true))
      expect(await current).toMatchObject({
        modifiedContent: 'latest\n',
        verifiedWorkingTreeTextPath: file
      })
    } finally {
      release.resolve()
      await earlier
      spy.mockRestore()
    }
    expect(await earlier).toMatchObject({ modifiedContent: 'earlier\n' })
    expect(await earlier).not.toHaveProperty('verifiedWorkingTreeTextPath')
  })

  it('retains added paths on an unborn branch', async () => {
    await writeFile(path.join(repo, 'file.txt'), 'new file\n')
    await git(['add', 'file.txt'])
    expect(await diff(true)).toMatchObject({
      originalContent: '',
      modifiedContent: 'new file\n'
    })
  })

  it('shows empty baselines for untracked and newly committed paths containing brackets', async () => {
    await writeFile(path.join(repo, 'seed.txt'), 'seed\n')
    gitCommit(repo, 'COMMIT_METADATA_MUST_NOT_BE_DIFF_CONTENT')
    const parentOid = (await git(['rev-parse', 'HEAD'])).trim()
    const filePath = 'new [draft].txt'
    await writeFile(path.join(repo, filePath), 'new content\n')

    expect(await readGitBlobAtIndexPath(repo, filePath)).toEqual({
      content: '',
      isBinary: false,
      exists: false,
      failed: false
    })
    expect(await readGitBlobAtOidPath(repo, 'HEAD', filePath)).toEqual({
      content: '',
      isBinary: false,
      exists: false,
      failed: false
    })
    expect(await getDiff(repo, filePath, false)).toMatchObject({
      originalContent: '',
      modifiedContent: 'new content\n'
    })

    await git(['add', '--', filePath])
    expect(await getDiff(repo, filePath, true)).toMatchObject({
      originalContent: '',
      modifiedContent: 'new content\n'
    })
    gitCommit(repo, 'add bracket path')
    const commitOid = (await git(['rev-parse', 'HEAD'])).trim()
    expect(await getCommitDiff(repo, { commitOid, parentOid, filePath })).toMatchObject({
      originalContent: '',
      modifiedContent: 'new content\n'
    })
  })
})
