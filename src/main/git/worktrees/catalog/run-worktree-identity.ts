import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { parseGitdirMarkerPayload } from '../../../../shared/git/metadata/gitdir-marker-payload'
import { resolveGitMetadataPath } from '../../../../shared/git/metadata/git-metadata-path'
import { fileStatSignature } from '../../../filesystem/file-stat-signature'

const MAX_POINTER_BYTES = 4_096

function directoryIdentity(stat: BigIntStats): string | undefined {
  // Some volumes report no birth time, or substitute mutable metadata time.
  // Inode alone is not enough: it may be reused after a worktree is removed.
  return stat.isDirectory() &&
    stat.ino > 0n &&
    stat.birthtimeNs > 0n &&
    stat.birthtimeNs !== stat.ctimeNs
    ? [stat.dev, stat.ino, stat.birthtimeNs].join(':')
    : undefined
}

async function readPointer(path: string): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.size === 0n || before.size > BigInt(MAX_POINTER_BYTES)) {
      return undefined
    }
    const bytes = Buffer.alloc(MAX_POINTER_BYTES + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const after = await lstat(path, { bigint: true })
    if (
      !after.isFile() ||
      BigInt(bytesRead) !== before.size ||
      fileStatSignature(before) !== fileStatSignature(after)
    ) {
      return undefined
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const line = decoder.decode(bytes.subarray(0, bytesRead)).replace(/\r?\n$/, '')
    return !line || /[\0\r\n]/.test(line) ? undefined : line
  } finally {
    await file.close()
  }
}

function pointerPath(base: string, pointer: string): string | undefined {
  const path = resolveGitMetadataPath(base, pointer)
  return path ? normalize(path) : undefined
}

/** Best effort, read-only identity for a standard native Linux linked worktree. The trusted
 * registered primary checkout sets the namespace; a backlink and common-dir entry must agree.
 * The digest keeps raw physical identifiers out of worker effect receipts. */
export async function readRunWorktreeIdentity(
  repoPath: string,
  worktreePath: string
): Promise<{ stamp: string; root: string; gitDir: string; commonDir: string } | undefined> {
  if (process.platform !== 'linux' || !isAbsolute(repoPath) || !isAbsolute(worktreePath)) {
    return undefined
  }
  try {
    const [primary, root] = await Promise.all([realpath(repoPath), realpath(worktreePath)])
    if (root === primary) {
      return undefined
    }
    const commonDir = join(primary, '.git')
    const namespace = join(commonDir, 'worktrees')
    if (
      !(await lstat(commonDir)).isDirectory() ||
      !(await lstat(namespace)).isDirectory() ||
      (await realpath(namespace)) !== namespace
    ) {
      return undefined
    }
    const rootIdentity = directoryIdentity(await lstat(root, { bigint: true }))
    if (!rootIdentity) {
      return undefined
    }
    const markerPath = join(root, '.git')
    const marker = await readPointer(markerPath)
    const pointer = marker && parseGitdirMarkerPayload(marker)
    const gitDir = pointer && pointerPath(root, pointer)
    if (!gitDir || dirname(gitDir) !== namespace) {
      return undefined
    }
    // Don't read anything in an arbitrary pointer target, even if it is a symlink
    // with a plausible worktree entry name.
    const adminIdentity = directoryIdentity(await lstat(gitDir, { bigint: true }))
    if (!adminIdentity || (await realpath(gitDir)) !== gitDir) {
      return undefined
    }
    const [backlink, common] = await Promise.all([
      readPointer(join(gitDir, 'gitdir')),
      readPointer(join(gitDir, 'commondir'))
    ])
    if (
      !backlink ||
      pointerPath(gitDir, backlink) !== markerPath ||
      !common ||
      pointerPath(gitDir, common) !== commonDir ||
      rootIdentity !== directoryIdentity(await lstat(root, { bigint: true })) ||
      adminIdentity !== directoryIdentity(await lstat(gitDir, { bigint: true }))
    ) {
      return undefined
    }
    const stamp = createHash('sha256')
      .update(JSON.stringify([root, rootIdentity, gitDir, adminIdentity]))
      .digest('hex')
    return { stamp, root, gitDir, commonDir }
  } catch {
    // Missing or unstable metadata must not fail worktree creation or normal worker settlement.
    return undefined
  }
}
