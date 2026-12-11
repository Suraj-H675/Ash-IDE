import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { runResultOid } from '../../../shared/orchestration-run-result'
import { parseWorktreeList } from '../../../shared/git/worktrees/git-worktree-porcelain-parser'
import { gitExecFileAsyncBuffer } from '../runner'
import { gitOptionalLocksDisabledEnv } from '../command-runner/git-process-env'

const MAX_PATHS = 500
const MAX_BYTES = 4 * 1024 * 1024
const MAX_PATH_BYTES = 128 * 1024
const GIT_PREFIX = [
  '--no-replace-objects',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false'
]

export class RunResultGitRefusal extends Error {}

function localReviewEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  )
  return {
    ...gitOptionalLocksDisabledEnv(env),
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0'
  }
}

export function createRunResultGitReader(signal?: AbortSignal) {
  const env = localReviewEnvironment()
  const read = async (cwd: string, args: string[]) =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      (
        await gitExecFileAsyncBuffer([...GIT_PREFIX, ...args], {
          cwd,
          env,
          signal,
          maxBuffer: MAX_BYTES,
          timeout: 4_000
        })
      ).stdout
    )
  const hasPath = async (path: string) => {
    try {
      await lstat(path)
      return true
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return false
      }
      throw error
    }
  }
  const exitedOne = (error: unknown) =>
    !!error && typeof error === 'object' && 'code' in error && error.code === 1
  const forbiddenConfiguration = async (path: string) => {
    // Refuse local/ambient filters (status may execute one), shallow stores and
    // lazily fetched objects rather than trusting process/version-specific fallbacks.
    try {
      await read(path, [
        'config',
        '--get-regexp',
        '^(filter\\..*\\.(clean|process)|remote\\..*\\.promisor|extensions\\.partialclone)$'
      ])
    } catch (error) {
      if (exitedOne(error)) {
        return
      }
      throw error
    }
    throw new RunResultGitRefusal(
      'This checkout uses a Git filter or partial clone that cannot be reviewed safely.'
    )
  }
  const checkout = async (path: string) => {
    const root = await realpath(path)
    const absoluteReported = async (option: string) => {
      const reported = (await read(root, ['rev-parse', '--path-format=absolute', option])).replace(
        /\r?\n$/,
        ''
      )
      if (!isAbsolute(reported)) {
        throw new RunResultGitRefusal('Git could not prove the exact checkout directory.')
      }
      return realpath(reported)
    }
    if ((await absoluteReported('--show-toplevel')) !== root) {
      throw new RunResultGitRefusal('The selected folder is not the root of its Git checkout.')
    }
    const commonDir = await absoluteReported('--git-common-dir')
    const gitDir = await absoluteReported('--absolute-git-dir')
    await forbiddenConfiguration(root)
    const guards = [
      join(commonDir, 'shallow'),
      join(commonDir, 'info', 'grafts'),
      ...[
        'MERGE_HEAD',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'rebase-merge',
        'rebase-apply',
        'sequencer',
        'BISECT_START'
      ].map((entry) => join(gitDir, entry))
    ]
    if ((await Promise.all(guards.map(hasPath))).some(Boolean)) {
      throw new RunResultGitRefusal(
        'The checkout is shallow, rewritten, or has a Git operation in progress.'
      )
    }
    const branch = (await read(root, ['symbolic-ref', '--quiet', 'HEAD'])).replace(/\r?\n$/, '')
    const oid = runResultOid((await read(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim())
    if (!oid || !branch.startsWith('refs/heads/')) {
      throw new RunResultGitRefusal('The checkout must have a committed local branch.')
    }
    const tracked = await read(root, ['ls-files', '-v', '-z'])
    if (tracked.split('\0').some((entry) => entry && !entry.startsWith('H '))) {
      throw new RunResultGitRefusal('The checkout has hidden, sparse, or unmerged index entries.')
    }
    const entries = await read(root, ['ls-files', '--stage', '-z'])
    if (entries.split('\0').some((entry) => entry.startsWith('160000 '))) {
      throw new RunResultGitRefusal('This review does not inspect Git submodule checkouts.')
    }
    if (
      await read(root, [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=all'
      ])
    ) {
      throw new RunResultGitRefusal('A worker checkout or the destination has uncommitted changes.')
    }
    return { path, root, commonDir, gitDir, branch, oid }
  }
  return {
    checkout,
    async registered(root: string) {
      const listing = await read(root, ['worktree', 'list', '--porcelain', '-z'])
      if (!listing.endsWith('\0\0')) {
        throw new RunResultGitRefusal('Git did not return a complete worktree inventory.')
      }
      return parseWorktreeList(listing, { nulDelimited: true })
    },
    async uniqueTip(root: string, commits: string[]) {
      const candidates = [...new Set(commits)]
      const maximal = (await read(root, ['merge-base', '--independent', ...candidates]))
        .trim()
        .split('\n')
      if (maximal.length === 1 && candidates.includes(maximal[0])) {
        return maximal[0]
      }
      return undefined
    },
    async contains(root: string, ancestor: string, tip: string) {
      try {
        await read(root, ['merge-base', '--is-ancestor', ancestor, tip])
        return true
      } catch (error) {
        if (exitedOne(error)) {
          return false
        }
        throw error
      }
    },
    async paths(root: string, target: string, tip: string) {
      const raw = await read(root, [
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=none',
        target,
        tip,
        '--'
      ])
      const paths = raw ? raw.split('\0') : []
      if (
        Buffer.byteLength(raw) > MAX_PATH_BYTES ||
        (raw && paths.pop() !== '') ||
        paths.length > MAX_PATHS ||
        paths.some((path) => !path)
      ) {
        throw new RunResultGitRefusal(
          'This result is too large to list completely. Review it in Source Control.'
        )
      }
      return paths
    }
  }
}
