import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OrchestrationDb } from '../../../../orchestration/db'
import { ACTIVE_WORKERS_IN_FOLDER_SQL } from '../../../../orchestration/db/worker-dispatch/worker-folder-lookup'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import type { WorkerTerminalHostScope } from '../../../../../../shared/worker-terminal-host-scope'
import type { PtyLivenessVerdict } from '../../../../../../shared/terminal/pty/lifecycle/pty-liveness-verdict'
import { createOrchestrationWorkerReleaseHarness } from './worker-release.test-support'

type Authority = NonNullable<ReturnType<OrcaRuntimeService['getOrchestrationDispatchAuthority']>>
const same = 'repo::/shared-folder'
const other = 'repo::/different-folder'
const originalWarning = 'The worker pane could not be revealed.'
const liveScope: WorkerTerminalHostScope = { kind: 'local', hostId: 'local' }
const h = createOrchestrationWorkerReleaseHarness()
const terminals = new Map<string, Authority>()
const liveness = new Map<string, PtyLivenessVerdict>()

function terminal(handle: string, worktreeId: string, digit: string): Authority {
  return {
    terminalHandle: handle,
    worktreeId,
    runtimeId: 'worker-fixture',
    ptyId: `pty_${digit}`,
    paneKey: [handle, ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa', digit].join('')].join(':'),
    processIncarnation: ['pty_', digit, ':process-1'].join(''),
    hostScope: liveScope,
    launchTokenHash: null
  }
}

beforeEach(() => {
  h.setup()
  terminals.clear()
  liveness.clear()
  terminals.set('term_worker', terminal('term_worker', same, '1'))
  terminals.set('term_peer', terminal('term_peer', same, '2'))
  liveness.set('pty_1', { status: 'live', ptyIds: ['pty_1'] })
  liveness.set('pty_2', { status: 'live', ptyIds: ['pty_2'] })
  vi.mocked(h.runtime.getOrchestrationDispatchAuthority).mockImplementation(
    (handle) => terminals.get(handle) ?? null
  )
  vi.mocked(h.runtime.getTerminalPaneKey).mockImplementation((handle) =>
    handle === 'term_coord' ? h.coordinatorPaneKey : (terminals.get(handle)?.paneKey ?? null)
  )
  vi.mocked(h.runtime.getTerminalProcessIncarnation).mockImplementation(
    (handle) => terminals.get(handle)?.processIncarnation ?? null
  )
  vi.spyOn(h.runtime, 'getPtyLivenessVerdict').mockImplementation((id) => liveness.get(id) ?? null)
  vi.mocked(h.runtime.showTerminal).mockImplementation(
    async (handle) =>
      ({
        handle,
        worktreeId: terminals.get(handle)?.worktreeId ?? same,
        status: 'running'
      }) as never
  )
  vi.mocked(h.runtime.showManagedTerminalWorkspace).mockImplementation(
    async (selector) =>
      ({
        id: selector === other ? other : same,
        repoId: 'repo'
      }) as never
  )
  vi.mocked(h.runtime.createTerminal).mockResolvedValue({
    handle: 'term_peer',
    worktreeId: same,
    title: 'second worker',
    warning: originalWarning
  })
})
afterEach(() => h.cleanup())

async function next(
  worktree = same
): Promise<{ warning?: string; state: string; dispatchId: string }> {
  const task = h.db.createTask({ spec: 'second task', runId: h.activeRunId })
  return (await h.call('orchestration.workerStart', {
    task: task.id,
    from: 'term_coord',
    agent: 'codex',
    worktree
  })) as { warning?: string; state: string; dispatchId: string }
}

it('adds a useful same-folder warning to the accepted existing-placement receipt without losing the reveal warning', async () => {
  const earlier = await h.startWorker({ terminal: 'term_worker' })
  const result = await next()
  expect(result.state).toBe('ready')
  expect(h.db.getWorkerDispatch(earlier.dispatchId)?.state).toBe('ready')
  expect(h.db.getWorkerDispatch(result.dispatchId)?.worktree_id).toBe(same)
  expect(h.runtime.sendTerminalAgentPrompt).toHaveBeenCalledTimes(2)
  expect(result.warning).toContain(originalWarning)
  expect(result.warning).toContain('Another worker assigned to this folder has a live terminal')
  expect(result.warning).toContain('Choose a separate folder or Git worktree')
})

it('reports a verified same-folder assignment without claiming an unobserved terminal is running', async () => {
  await h.startWorker({ terminal: 'term_worker' })
  liveness.set('pty_1', { status: 'unverifiable', reason: 'fixture cannot confirm liveness' })
  const result = await next()
  expect(result.state).toBe('ready')
  expect(result.warning).toContain(
    'Another worker is assigned to this folder; its terminal liveness is unverified.'
  )
  expect(result.warning).not.toContain('has a live terminal')
})

it('leaves a different resolved folder alone, even when another worker is live', async () => {
  await h.startWorker({ terminal: 'term_worker' })
  terminals.get('term_peer')!.worktreeId = other
  vi.mocked(h.runtime.createTerminal).mockResolvedValue({
    handle: 'term_peer',
    worktreeId: other,
    title: 'other workspace',
    warning: originalWarning
  })
  expect(await next(other)).toMatchObject({ state: 'ready', warning: originalWarning })
})

it.each([
  'superseded',
  'replaced process',
  'stopped',
  'exited',
  'missing terminal authority',
  'remote assignment',
  'remote live terminal',
  'inspection error'
] as const)(
  'preserves ordinary acceptance and only the original warning after %s',
  async (cohort) => {
    const first = await h.startWorker({ terminal: 'term_worker' })
    const old = terminals.get('term_worker')!
    if (cohort === 'superseded') {
      // Preserve a stale retained row alongside a newer attempt, as an older DB may have.
      h.settle(first.taskId, first.dispatchId, 'succeeded')
      h.db.updateTaskStatus(first.taskId, 'ready')
      h.db.createStartingWorkerDispatch({
        taskId: first.taskId,
        creator: { kind: 'system' },
        maxDepth: Number.MAX_SAFE_INTEGER,
        startOptions: {}
      })
      h.db.db
        .prepare("UPDATE dispatch_contexts SET status = 'dispatched' WHERE id = ?")
        .run(first.dispatchId)
      h.db.db
        .prepare("UPDATE worker_dispatches SET state = 'ready' WHERE dispatch_id = ?")
        .run(first.dispatchId)
    } else if (cohort === 'replaced process') {
      old.processIncarnation = 'successor-on-same-handle'
    } else if (cohort === 'stopped') {
      h.runtime.markPtyStopRequested(old.ptyId)
    } else if (cohort === 'exited') {
      liveness.set(old.ptyId, { status: 'exited' })
    } else if (cohort === 'missing terminal authority') {
      terminals.delete('term_worker')
    } else if (cohort === 'remote assignment') {
      h.db.db
        .prepare('UPDATE dispatch_contexts SET host_scope = ? WHERE id = ?')
        .run(JSON.stringify({ kind: 'ssh', targetId: 'other-host' }), first.dispatchId)
    } else if (cohort === 'remote live terminal') {
      old.hostScope = { kind: 'ssh', targetId: 'other-host' }
    } else {
      vi.mocked(h.runtime.getPtyLivenessVerdict).mockImplementation(() => {
        throw new Error('synthetic observation failure')
      })
    }
    expect(await next()).toMatchObject({ state: 'ready', warning: originalWarning })
    expect(h.runtime.sendTerminalAgentPrompt).toHaveBeenCalledTimes(2)
  }
)

it('looks at the settled receipt, not a peer that completed during the second prompt acknowledgement', async () => {
  const first = await h.startWorker({ terminal: 'term_worker' })
  const input = h.deferred<Awaited<ReturnType<OrcaRuntimeService['sendTerminalAgentPrompt']>>>()
  const sent = h.deferred<void>()
  vi.mocked(h.runtime.sendTerminalAgentPrompt).mockImplementationOnce(async () => {
    sent.resolve()
    return input.promise
  })
  const starting = next()
  await sent.promise
  h.settle(first.taskId, first.dispatchId, 'succeeded')
  input.resolve({ handle: 'term_peer', accepted: true, bytesWritten: 1 })
  expect(await starting).toMatchObject({ state: 'ready', warning: originalWarning })
})

it('warns once when several distinct exact local workers already share the folder', async () => {
  await h.startWorker({ terminal: 'term_worker' })
  terminals.set('term_third', terminal('term_third', same, '3'))
  liveness.set('pty_3', { status: 'live', ptyIds: ['pty_3'] })
  await h.startWorker({ terminal: 'term_third' })
  const result = await next()
  expect(result.warning?.split('\n')).toEqual([
    originalWarning,
    'Another worker assigned to this folder has a live terminal. Their edits may overlap. Choose a separate folder or Git worktree, or run workers one at a time.'
  ])
})

it('does not treat two distinct pane handles for the same runtime PTY as overlapping workers', async () => {
  await h.startWorker({ terminal: 'term_worker' })
  const earlier = terminals.get('term_worker')!
  const current = terminals.get('term_peer')!
  current.ptyId = earlier.ptyId
  current.processIncarnation = earlier.processIncarnation
  expect(await next()).toMatchObject({ state: 'ready', warning: originalWarning })
})

const folderIndex = 'idx_worker_dispatches_active_folder'

function insertWorkerHistory(db: OrchestrationDb): void {
  db.db
    .prepare(
      'WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 1000) ' +
        "INSERT INTO worker_dispatches (dispatch_id, worktree_id, state) SELECT 'settled-' || n, ?, 'succeeded' FROM history"
    )
    .run(same)
  const insert = db.db.prepare(
    'INSERT INTO worker_dispatches (dispatch_id, worktree_id, state) VALUES (?, ?, ?)'
  )
  insert.run('current-assignment', same, 'starting')
  insert.run('unrelated-active', other, 'ready')
}

function expectIndexedFolderLookup(db: OrchestrationDb): void {
  const args = [same, 'current-assignment', 32] as const
  const plan = db.db
    .prepare(['EXPLAIN QUERY PLAN', ACTIVE_WORKERS_IN_FOLDER_SQL].join(' '))
    .all(...args)
    .map((row) => String(row.detail))
  expect(plan).toHaveLength(1)
  expect(plan[0]).toMatch(
    /SEARCH worker_dispatches USING (?:COVERING )?INDEX idx_worker_dispatches_active_folder \(worktree_id=\?\)/
  )
  expect(plan.some((detail) => /SCAN/i.test(detail))).toBe(false)
  expect(db.db.prepare(ACTIVE_WORKERS_IN_FOLDER_SQL).all(...args)).toEqual([])
}

it('uses an indexed folder search even when settled history and other-folder workers outnumber peers', async () => {
  insertWorkerHistory(h.db)
  expectIndexedFolderLookup(h.db)
  expect(await next()).toMatchObject({ state: 'ready', warning: originalWarning })
})

it('installs the additive index when reopening an existing schema v46 database without losing rows', () => {
  const root = mkdtempSync(join(tmpdir(), 'ash-worker-folder-'))
  const path = join(root, 'test.sqlite')
  try {
    const old = new OrchestrationDb(path)
    let version
    try {
      old.db.exec(['DROP INDEX IF EXISTS', folderIndex].join(' '))
      insertWorkerHistory(old)
      version = old.db.prepare('PRAGMA user_version').get()
      expect(version).toEqual({ user_version: 46 })
    } finally {
      old.close()
    }
    const reopened = new OrchestrationDb(path)
    try {
      expect(reopened.db.prepare('PRAGMA user_version').get()).toEqual(version)
      expect(reopened.db.prepare('SELECT count(*) AS count FROM worker_dispatches').get()).toEqual({
        count: 1002
      })
      expectIndexedFolderLookup(reopened)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
