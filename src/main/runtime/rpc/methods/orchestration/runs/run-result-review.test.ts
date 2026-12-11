import { afterEach, beforeEach, expect, it as platformTest, vi } from 'vitest'
import type { RunResultReview } from '../../../../../../shared/orchestration-run-result'
import { constants } from 'node:fs'
import type * as fs from 'node:fs/promises'
import type * as gitRunner from '../../../../../git/runner'
import { LOCAL_CLI_RPC_CALLER } from '../../../rpc-caller-identity'
import { createWorkerWorktree } from '../worker/worker-worktree-creation'
import type { WorkerEffect } from '../worker/worker-topology'
import { createOrchestrationRpcHarness } from '../rpc-test-harness'
import { materializeRuntimeLocalWorktree } from '../../../../workspaces/creation/runtime-local-worktree-materialization'
import { createWorktreeCreateTimingRecorder } from '../../../../../workspaces/creation/worktree-create-timing'
import { readRunWorktreeIdentity } from '../../../../../git/worktrees/catalog/run-worktree-identity'
import { reconcileLifecycleMessage } from '../../../../orchestration/lifecycle-reconciliation'

vi.mock('../../../../../git/worktrees/content-paths/worktree-include-file', () => ({
  resolveWorktreeIncludePaths: async () => []
}))
vi.mock('../../../../../git/worktrees/content-paths/worktree-shared-directories', () => ({
  resolveWorktreeSharedDirectories: async () => []
}))

const mocks = vi.hoisted(() => ({
  git: vi.fn(),
  stat: vi.fn(),
  open: vi.fn(),
  realpath: vi.fn()
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fs>()),
  realpath: mocks.realpath,
  lstat: mocks.stat,
  open: mocks.open
}))
vi.mock('../../../../../git/runner', async (original) => ({
  ...(await original<typeof gitRunner>()),
  gitExecFileAsyncBuffer: mocks.git
}))

const targetOid = 'a'.repeat(40)
const firstOid = 'b'.repeat(40)
const lastOid = 'c'.repeat(40)
const unrelatedOid = 'd'.repeat(40)
const into = 'project::/review-target'
const branch = 'refs/heads/main'
const common = '/review-target/.git'
const fixturePath = (slot: number) => `/run-worker-${slot}`
const instanceId = (slot: number) => `worker-instance-${slot}`
const worktreeId = (slot: number) => `project::${fixturePath(slot)}`
const paths = ['a change.txt', 'renamed-before', 'renamed-after', 'literal\nline.txt', 'emoji-🚀']
const h = createOrchestrationRpcHarness()
const it = platformTest.runIf(process.platform === 'linux')

const denied = (code: string | number) => Object.assign(new Error('synthetic refusal'), { code })

const adminPath = (slot: number) => [common, 'worktrees', slot === 1 ? 'one' : 'two'].join('/')
const diskDirs = new Map<string, { inode: bigint; birth: bigint; ctime: bigint }>()
const diskPointers = new Map<string, string>()
const markDirectory = (path: string, inode: bigint, birth = 1_800_000_000_000_000_000n) => {
  diskDirs.set(path, { inode, birth, ctime: birth + 1n })
}
function installPhysicalCheckout(slot: number, admin: string, inode: bigint, birth?: bigint) {
  const root = fixturePath(slot)
  markDirectory(root, inode, birth)
  markDirectory(admin, inode + 810n, birth)
  diskPointers.set([root, '.git'].join('/'), ['gitdir: ', admin, '\n'].join(''))
  diskPointers.set([admin, 'gitdir'].join('/'), [root, '/.git\n'].join(''))
  diskPointers.set([admin, 'commondir'].join('/'), '../..\n')
}

function resetPhysicalFixtures() {
  diskDirs.clear()
  diskPointers.clear()
  markDirectory(common, 1n)
  markDirectory([common, 'worktrees'].join('/'), 2n)
  installPhysicalCheckout(1, adminPath(1), 9_007_199_254_740_993n)
  installPhysicalCheckout(2, adminPath(2), 9_007_199_254_740_995n)

  const mockStats = (path: string) => {
    const pointer = diskPointers.get(path)
    const entry = diskDirs.get(path)
    if (!entry && !pointer) {
      throw denied('ENOENT')
    }
    return {
      dev: 42n,
      ino: entry?.inode ?? 75n,
      birthtimeNs: entry?.birth ?? 70n,
      ctimeNs: entry?.ctime ?? 85n,
      mtimeNs: 81n,
      size: BigInt(pointer ? Buffer.byteLength(pointer) : 0),
      isDirectory: () => !!entry,
      isFile: () => !!pointer
    }
  }
  mocks.stat.mockImplementation(async (path: string) => mockStats(path))
  mocks.open.mockImplementation(async (path: string, flags: number) => {
    expect(flags).toBe(constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const pointer = diskPointers.get(path)
    if (!pointer) {
      throw denied('ENOENT')
    }
    return {
      stat: async () => mockStats(path),
      read: async (buffer: Buffer) => ({ bytesRead: buffer.write(pointer) }),
      close: async () => {}
    }
  })
}

function repository() {
  const worktrees = new Map([
    ['/review-target', { oid: targetOid, branch, gitDir: common, common, dirty: false }],
    [
      fixturePath(1),
      {
        oid: firstOid,
        branch: 'refs/heads/worker-1',
        gitDir: `${common}/worktrees/one`,
        common,
        dirty: false
      }
    ],
    [
      fixturePath(2),
      {
        oid: lastOid,
        branch: 'refs/heads/worker-2',
        gitDir: `${common}/worktrees/two`,
        common,
        dirty: false
      }
    ]
  ])
  const shape = {
    maximal: [lastOid],
    containsTarget: true,
    diff: `${paths.join('\0')}\0`,
    filter: false
  }
  const beforeRead = vi.fn<(args: string[], cwd: string) => void>()
  mocks.git.mockImplementation(
    async (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
      const cwd = options.cwd
      const root = worktrees.get(cwd)
      if (!root) {
        throw denied('ENOENT')
      }
      expect(args.slice(0, 5)).toEqual([
        '--no-replace-objects',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false'
      ])
      expect(options.env).toMatchObject({
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0'
      })
      expect(options.env.GIT_DIR).toBeUndefined()
      const command = args.slice(5)
      beforeRead(command, cwd)
      let stdout: string
      switch (command[0]) {
        case 'config':
          if (!shape.filter) {
            throw denied(1)
          }
          stdout = 'filter.test.process synthetic\n'
          break
        case 'symbolic-ref':
          stdout = `${root.branch}\n`
          break
        case 'rev-parse':
          stdout = `${
            (
              {
                '--show-toplevel': cwd,
                '--git-common-dir': root.common,
                '--absolute-git-dir': root.gitDir,
                'HEAD^{commit}': root.oid
              } as Record<string, string>
            )[command.at(-1)!]
          }\n`
          break
        case 'ls-files':
          stdout = command.includes('-v') ? 'H safe.txt\0' : `100644 ${targetOid} 0\tsafe.txt\0`
          break
        case 'status':
          stdout = root.dirty ? '?? dirty-file\0' : ''
          break
        case 'merge-base':
          if (command[1] === '--independent') {
            expect(new Set(command.slice(2))).toEqual(new Set([firstOid, lastOid]))
            stdout = `${shape.maximal.join('\n')}\n`
          } else if (shape.containsTarget) {
            stdout = ''
          } else {
            throw denied(1)
          }
          break
        case 'diff':
          expect(command).toEqual([
            'diff',
            '--name-only',
            '-z',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--ignore-submodules=none',
            targetOid,
            lastOid,
            '--'
          ])
          stdout = shape.diff
          break
        case 'worktree':
          stdout = [...worktrees]
            .map(([dir, row]) =>
              [`worktree ${dir}`, `HEAD ${row.oid}`, `branch ${row.branch}`, '', ''].join('\0')
            )
            .join('')
          break
        default:
          throw new Error(`Unexpected non-read Git argv ${String(command)}`)
      }
      return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }
    }
  )
  return { worktrees, shape, beforeRead }
}

function fixture() {
  const { db, runtime, ctx, activeRunId: runId } = h.setup()
  const metadata = new Map([
    [worktreeId(1), instanceId(1)],
    [worktreeId(2), instanceId(2)]
  ])
  vi.spyOn(runtime, 'requireStore').mockReturnValue({
    getRepos: () => [
      { id: 'project', path: '/review-target', kind: 'git', executionHostId: 'local' }
    ],
    getWorktreeMetaForHost: (id: string, host: string) => {
      expect(host).toBe('local')
      return { instanceId: metadata.get(id) }
    }
  } as ReturnType<typeof runtime.requireStore>)
  const call = (method: string, params: Record<string, unknown>) =>
    h.call(method, params, { ...ctx, caller: LOCAL_CLI_RPC_CALLER })
  vi.mocked(runtime.getTerminalPaneKey).mockImplementation((handle) =>
    handle === 'term_coord'
      ? h.coordinatorPaneKey
      : `${handle}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${handle.at(-1)}`
  )
  async function start(slot: number, supervised = true, taskId?: string, missingStamp = false) {
    const physical = missingStamp
      ? undefined
      : await readRunWorktreeIdentity('/review-target', fixturePath(slot))
    const { dispatch, task } = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId,
      taskSpec: `Worker ${slot}`,
      taskRunId: runId,
      startOptions: {}
    })
    const handle = `term_worker_${slot}`
    db.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle,
      paneKey: runtime.getTerminalPaneKey(handle),
      processIncarnation: runtime.getTerminalProcessIncarnation(handle),
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      worktreeId: worktreeId(slot),
      setupState: 'not_applicable',
      effects: [
        {
          kind: 'worktree',
          action: supervised ? 'created_child' : 'reused',
          id: worktreeId(slot),
          instanceId: instanceId(slot),
          physicalStamp: physical?.stamp
        }
      ]
    })
    db.markWorkerDispatchReady(dispatch.id)
    return {
      dispatchId: dispatch.id,
      taskId: task.id,
      report: (oid?: string, from = handle, extra: Record<string, string> = {}) =>
        call('orchestration.send', {
          from,
          type: 'worker_done',
          subject: 'Worker result',
          payload: JSON.stringify({
            taskId: task.id,
            dispatchId: dispatch.id,
            outcome: 'succeeded',
            ...extra
          }),
          resultCommit: oid
        })
    }
  }
  const review = (destination = into) =>
    call('orchestration.runReview', { id: runId, into: destination }) as Promise<RunResultReview>
  return { db, runId, review, start, metadata, ctx }
}

async function completed() {
  const f = fixture()
  const first = await f.start(1)
  const last = await f.start(2)
  expect(await first.report(firstOid)).toMatchObject({
    lifecycle: { action: 'completed', resultCommit: firstOid }
  })
  expect(await last.report(lastOid)).toMatchObject({
    lifecycle: { action: 'completed', resultCommit: lastOid }
  })
  return { ...f, first, last }
}

beforeEach(() => {
  mocks.realpath.mockImplementation(async (path: string) => path)
  resetPhysicalFixtures()
  vi.stubEnv('GIT_DIR', '/ambient-do-not-use')
})
afterEach(() => {
  h.cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it('lists the exact local fast-forward and all NUL-delimited paths without changing Run state', async () => {
  const f = await completed()
  repository()
  const before = f.db.listTasks({ runId: f.runId })
  const facts = f.db.getAttemptObservationFacts(f.first.dispatchId)
  expect(facts.at(-1)).toMatchObject({
    facet: 'worker_report',
    payload: {
      resultCommit: {
        oid: firstOid,
        worktreeId: worktreeId(1),
        instanceId: instanceId(1),
        physicalStamp: expect.stringMatching(/^[a-f0-9]{64}$/)
      }
    }
  })
  const reportFact = facts.find((fact) => fact.facet === 'worker_report')!
  const mail = f.db.getMessageById(reportFact.id.slice('worker_report:'.length))!
  expect(reconcileLifecycleMessage(f.db, mail)).not.toHaveProperty('resultCommit')
  expect(f.db.getAttemptObservationFacts(f.first.dispatchId)).toEqual(facts)
  const result = await f.review()
  expect(result).toMatchObject({
    status: 'verified',
    destination: { worktreeId: into, oid: targetOid, branch },
    results: expect.arrayContaining([
      {
        dispatchId: f.first.dispatchId,
        taskId: f.first.taskId,
        oid: firstOid,
        worktreeId: worktreeId(1)
      },
      {
        dispatchId: f.last.dispatchId,
        taskId: f.last.taskId,
        oid: lastOid,
        worktreeId: worktreeId(2)
      }
    ]),
    tip: lastOid,
    paths
  })
  expect(f.db.listTasks({ runId: f.runId })).toEqual(before)
  expect(f.db.getAttemptObservationFacts(f.first.dispatchId)).toEqual(facts)
})

it('does not let a wrong actor or a late duplicate upgrade a successful outcome with no commit', async () => {
  const f = fixture()
  const worker = await f.start(1)
  expect(await worker.report(firstOid, 'term_intruder_3')).not.toMatchObject({
    lifecycle: { action: 'completed', resultCommit: firstOid }
  })
  expect(f.db.getTask(worker.taskId)?.status).toBe('dispatched')
  expect(await worker.report(undefined, undefined, { resultCommit: firstOid })).toMatchObject({
    lifecycle: { action: 'completed' }
  })
  const before = f.db.getTask(worker.taskId)
  await worker.report(lastOid)
  expect(f.db.getTask(worker.taskId)).toEqual(before)
  expect(JSON.stringify(f.db.getAttemptObservationFacts(worker.dispatchId))).not.toContain(
    'resultCommit'
  )
  await expect(f.review()).resolves.toMatchObject({
    status: 'report-only',
    reason: expect.stringMatching(/no accepted result commit/)
  })
  expect(mocks.git).not.toHaveBeenCalled()
})

it.each([
  ['shared worktree', firstOid, false],
  ['malformed OID', 'HEAD~1', true],
  ['omitted OID', undefined, true]
] as const)(
  'allows normal completion with %s but never invents commit evidence',
  async (_label, value, supervised) => {
    const f = fixture()
    const worker = await f.start(1, supervised)
    const receipt = await worker.report(value)
    expect(receipt).toMatchObject({ lifecycle: { action: 'completed' } })
    expect(receipt).not.toHaveProperty('lifecycle.resultCommit')
    await expect(f.review()).resolves.toMatchObject({ status: 'report-only' })
    expect(mocks.git).not.toHaveBeenCalled()
  }
)

it.each([
  [
    'dirty destination',
    /uncommitted/,
    (repo: ReturnType<typeof repository>) => {
      repo.worktrees.get('/review-target')!.dirty = true
    }
  ],
  [
    'dirty worker',
    /uncommitted/,
    (repo: ReturnType<typeof repository>) => {
      repo.worktrees.get(fixturePath(2))!.dirty = true
    }
  ],
  [
    'moved worker',
    /reported commit/,
    (repo: ReturnType<typeof repository>) => {
      repo.worktrees.get(fixturePath(2))!.oid = unrelatedOid
    }
  ],
  [
    'foreign Git directory',
    /original physical checkout/,
    (repo: ReturnType<typeof repository>) => {
      repo.worktrees.get(fixturePath(1))!.common = '/foreign-git'
    }
  ],
  [
    'divergent workers',
    /contains all/,
    (repo: ReturnType<typeof repository>) => {
      repo.shape.maximal = [firstOid, lastOid]
    }
  ],
  [
    'divergent destination',
    /cannot fast-forward/,
    (repo: ReturnType<typeof repository>) => {
      repo.shape.containsTarget = false
    }
  ],
  [
    'partial listing',
    /list completely/,
    (repo: ReturnType<typeof repository>) => {
      repo.shape.diff = 'missing NUL termination'
    }
  ],
  [
    'unbounded paths',
    /list completely/,
    (repo: ReturnType<typeof repository>) => {
      repo.shape.diff = 'path\0'.repeat(501)
    }
  ],
  [
    'configured filter',
    /Git filter/,
    (repo: ReturnType<typeof repository>) => {
      repo.shape.filter = true
    }
  ],
  [
    'destination changes on diff',
    /checkout moved/,
    (repo: ReturnType<typeof repository>) => {
      repo.beforeRead.mockImplementation((command) => {
        if (command[0] === 'diff') {
          repo.worktrees.get('/review-target')!.oid = unrelatedOid
        }
      })
    }
  ]
] as const)(
  'refuses %s rather than producing a partial or stale proposal',
  async (_label, reason, change) => {
    const f = await completed()
    const repo = repository()
    change(repo)
    await expect(f.review()).resolves.toMatchObject({ status: 'report-only', reason })
  }
)

it('refuses a same-path replacement, unsupported destination and paired reader before any Git read', async () => {
  const f = await completed()
  await expect(f.review('project::/different-dest')).resolves.toMatchObject({
    status: 'report-only'
  })
  f.metadata.set(worktreeId(1), 'replacement')
  await expect(f.review()).resolves.toMatchObject({
    status: 'report-only',
    reason: expect.stringMatching(/original local worktree/)
  })
  await expect(
    h.call(
      'orchestration.runReview',
      { id: f.runId, into },
      {
        ...f.ctx,
        caller: { kind: 'paired-device', deviceId: 'test-device' }
      }
    )
  ).resolves.toMatchObject({ status: 'report-only', reason: expect.stringMatching(/local CLI/) })
  expect(mocks.git).not.toHaveBeenCalled()
})

it('does not promote a report from a prior attempt copied into a newer task result', async () => {
  const f = fixture()
  const earlier = await f.start(1)
  await earlier.report(firstOid)
  const oldResult = f.db.getTask(earlier.taskId)!.result!
  f.db.updateTaskStatus(earlier.taskId, 'ready')
  const successor = await f.start(2, true, earlier.taskId)
  expect(await successor.report()).toMatchObject({ lifecycle: { action: 'completed' } })
  f.db.updateTaskStatus(earlier.taskId, 'completed', oldResult)
  expect(f.db.getTask(earlier.taskId)?.result).toBe(oldResult)
  await expect(f.review()).resolves.toMatchObject({
    status: 'report-only',
    reason: expect.stringMatching(/no accepted result commit/)
  })
  expect(mocks.git).not.toHaveBeenCalled()
})

it('refuses a physically replaced checkout whose catalog ID, branch and commit still match', async () => {
  const f = await completed()
  const repo = repository()
  const sameWorker = repo.worktrees.get(fixturePath(1))!
  sameWorker.gitDir = `${common}/worktrees/recreated-one`
  installPhysicalCheckout(1, sameWorker.gitDir, 9_007_199_254_740_997n)
  expect(f.metadata.get(worktreeId(1))).toBe(instanceId(1))
  expect(sameWorker.oid).toBe(firstOid)
  await expect(f.review()).resolves.toMatchObject({
    status: 'report-only',
    reason: expect.stringMatching(/original physical checkout/)
  })
})

it('refuses same-path and same-inode replacement even when it occurs after the diff', async () => {
  const f = await completed()
  const repo = repository()
  repo.beforeRead.mockImplementation((command) => {
    if (command[0] === 'diff') {
      installPhysicalCheckout(
        1,
        adminPath(1),
        diskDirs.get(fixturePath(1))!.inode,
        diskDirs.get(fixturePath(1))!.birth + 5n
      )
    }
  })
  await expect(f.review()).resolves.toMatchObject({
    status: 'report-only',
    reason: expect.stringMatching(/original physical checkout/)
  })
})

it.each([
  'legacy missing stamp',
  'no birth time',
  'ctime substitute',
  'foreign Git pointer',
  'mismatched backlink'
] as const)(
  'preserves successful worker settlement without claiming a result for %s',
  async (fixtureMode) => {
    const f = fixture()
    const root = fixturePath(1)
    const admin = adminPath(1)
    if (fixtureMode === 'no birth time') {
      diskDirs.get(root)!.birth = 0n
    } else if (fixtureMode === 'ctime substitute') {
      diskDirs.get(admin)!.birth = diskDirs.get(admin)!.ctime
    } else if (fixtureMode === 'foreign Git pointer') {
      diskPointers.set([root, '.git'].join('/'), 'gitdir: /different-repo/.git/worktrees/one\n')
    } else if (fixtureMode === 'mismatched backlink') {
      diskPointers.set([admin, 'gitdir'].join('/'), '/different-checkout/.git\n')
    }
    const worker = await f.start(1, true, undefined, fixtureMode === 'legacy missing stamp')
    const receipt = await worker.report(firstOid)
    expect(receipt).toMatchObject({ lifecycle: { action: 'completed' } })
    expect(receipt).not.toHaveProperty('lifecycle.resultCommit')
    await expect(f.review()).resolves.toMatchObject({ status: 'report-only' })
    expect(mocks.git).not.toHaveBeenCalled()
    expect(mocks.open.mock.calls.map(([path]) => path)).not.toContain(
      '/different-repo/.git/worktrees/one/gitdir'
    )
  }
)

it.each([true, false])(
  'materializes the same workspace with optional physical proof (%s)',
  async (available) => {
    if (!available) {
      diskDirs.get(adminPath(1))!.birth = 0n
    }
    const onRunWorktreeIdentity = vi.fn()
    const expected = await readRunWorktreeIdentity('/review-target', fixturePath(1))
    const publish = vi.fn((row) => {
      if (available) {
        expect(onRunWorktreeIdentity).toHaveBeenCalledExactlyOnceWith(
          row.instanceId,
          expected?.stamp
        )
      } else {
        expect(onRunWorktreeIdentity).not.toHaveBeenCalled()
      }
      return 'published'
    })
    const materialized = await materializeRuntimeLocalWorktree({
      request: { name: 'run-worker', repoSelector: 'project', onRunWorktreeIdentity },
      repo: {
        id: 'project',
        path: '/review-target',
        displayName: 'Review target',
        badgeColor: '',
        addedAt: 0
      },
      store: { setWorktreeMeta: (_target, updates) => updates } as Parameters<
        typeof materializeRuntimeLocalWorktree
      >[0]['store'],
      settings: { workspaceDir: '/worktree-base', nestWorkspaces: false },
      created: {
        path: fixturePath(1),
        isBare: false,
        isMainWorktree: false,
        head: firstOid,
        branch: 'refs/heads/worker-1'
      },
      remoteTrackingBase: null,
      sparseDirectories: [],
      checkoutExistingBranch: false,
      baseBranch: 'main',
      branchName: 'worker-1',
      effectiveRequestedName: 'Worker 1',
      effectiveSanitizedName: 'worker-1',
      displayNameKind: 'user',
      localWorktreeGitOptions: {},
      onMetadataPersisted: publish,
      timing: createWorktreeCreateTimingRecorder()
    })
    expect(!!expected).toBe(available)
    expect(materialized).toMatchObject({
      worktree: { id: worktreeId(1), instanceId: expect.any(String) },
      metadataResult: 'published'
    })
    expect(publish).toHaveBeenCalledOnce()
    expect(mocks.git).not.toHaveBeenCalled()
  }
)

it.each(['root', 'admin'] as const)(
  'refuses when only the stamped %s directory was replaced',
  async (changed) => {
    const f = await completed()
    repository()
    const entry = diskDirs.get(changed === 'root' ? fixturePath(1) : adminPath(1))!
    entry.inode++
    await expect(f.review()).resolves.toMatchObject({
      status: 'report-only',
      reason: expect.stringMatching(/original physical checkout/)
    })
  }
)

it.each([true, false])(
  'records physical evidence only for the created managed instance (%s)',
  async (sameInstance) => {
    const { db, runtime, activeRunId: runId } = h.setup()
    const stamp = 'a'.repeat(64)
    const { dispatch } = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskSpec: 'Worker to review',
      taskRunId: runId,
      startOptions: {}
    })
    vi.spyOn(runtime, 'createManagedWorktree').mockImplementationOnce(async (request) => {
      request.onRunWorktreeIdentity?.(
        sameInstance ? 'created-instance' : 'different-instance',
        stamp
      )
      return {
        worktree: { id: 'repo::created', repoId: 'repo', instanceId: 'created-instance' },
        startupTerminal: { spawned: true, handle: 'term_worker' }
      } as never
    })
    vi.spyOn(runtime, 'listTerminals').mockResolvedValue({
      terminals: [],
      totalCount: 0,
      truncated: false
    })
    const effects: WorkerEffect[] = []
    const result = await createWorkerWorktree({
      runtime,
      db,
      dispatchId: dispatch.id,
      requestedWorktree: 'new-top-level',
      target: { repoSelector: 'repo' },
      params: { name: 'new-worker', from: 'term_coord' },
      agent: 'codex',
      withAgentTerminal: true,
      effects
    })
    expect(result.terminalHandle).toBe('term_worker')
    const effect = JSON.parse(db.getWorkerDispatch(dispatch.id)!.effects).find(
      (entry: { kind: string }) => entry.kind === 'worktree'
    )
    expect(effect).toMatchObject({ id: 'repo::created', instanceId: 'created-instance' })
    expect(effect.physicalStamp).toBe(sameInstance ? stamp : undefined)
  }
)
