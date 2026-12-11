import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ call: vi.fn(), remote: false }))
vi.mock('../runtime-client', async () => {
  const { RuntimeClientError, RuntimeRpcFailureError } = await import('../runtime/types.js')
  return {
    RuntimeClient: class {
      get isRemote() {
        return mocks.remote
      }
      call = mocks.call
    },
    RuntimeClientError,
    RuntimeRpcFailureError,
    getDefaultUserDataPath: vi.fn(() => '/synthetic-ash-profile'),
    serveOrcaApp: vi.fn()
  }
})

import { main } from '../index'
import { okFixture } from '../test-fixtures'

const oid = 'a'.repeat(40)
const result = {
  status: 'verified',
  runId: 'run-example',
  destination: { worktreeId: 'repo::/main', branch: 'refs/heads/main', oid: 'b'.repeat(40) },
  results: [
    { taskId: 'task-example', dispatchId: 'dispatch-example', worktreeId: 'repo::/worker', oid }
  ],
  tip: oid,
  paths: ['plain', 'dirty\nline \x1b[0m', '\x9bC1', 'bidirectional\u202eee']
}

const args = ['orchestration', 'run-review', '--id', 'run-example', '--into', 'repo::/main']

afterEach(() => {
  vi.restoreAllMocks()
  mocks.call.mockReset()
  mocks.remote = false
  process.exitCode = 0
})

it('routes the real command to one review RPC, and quotes unusual paths in human and JSON output', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  mocks.call.mockResolvedValue(okFixture('review-receipt', result))
  await main(args, '/synthetic-client-cwd')
  expect(mocks.call).toHaveBeenCalledExactlyOnceWith('orchestration.runReview', {
    id: 'run-example',
    into: 'repo::/main'
  })
  const output = String(log.mock.lastCall?.[0])
  expect(output).toContain('Verified reported result')
  expect(output).toContain(oid)
  expect(output).toContain('"dirty\\nline \\u001b[0m"')
  expect(output).toContain('"\\u009bC1"')
  expect(output).toContain('No Git changes were made.')
  await main([...args, '--json'], '/synthetic-client-cwd')
  const json = String(log.mock.lastCall?.[0])
  expect(json).not.toContain('\x9b')
  expect(json).not.toContain('\u202e')
  expect(JSON.parse(json).result.paths).toEqual(result.paths)
})

it('declines a remote selection before any invocation', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.remote = true
  await main(args, '/synthetic-client-cwd')
  expect(mocks.call).not.toHaveBeenCalled()
  expect(error.mock.calls.flat().join(' ')).toContain('only available from the local CLI')
})

it('reports a commit through the existing worker_done mutation and warns when it was not recorded', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const command = [
    'orchestration',
    'send',
    '--from',
    'term_worker',
    '--type',
    'worker_done',
    '--subject',
    'finished',
    '--task-id',
    'task-example',
    '--dispatch-id',
    'dispatch-example',
    '--outcome',
    'succeeded',
    '--result-commit',
    oid
  ]
  mocks.call.mockResolvedValueOnce(
    okFixture('report', {
      message: { id: 'msg-first' },
      lifecycle: { action: 'completed', resultCommit: oid }
    })
  )
  await main(command, '/synthetic-client-cwd')
  expect(mocks.call).toHaveBeenLastCalledWith(
    'orchestration.send',
    expect.objectContaining({
      resultCommit: oid,
      payload: JSON.stringify({
        taskId: 'task-example',
        dispatchId: 'dispatch-example',
        outcome: 'succeeded'
      }),
      waitForLifecycleSettlement: true
    }),
    expect.objectContaining({ orchestrationRequestId: expect.any(String) })
  )
  expect(log.mock.calls.flat().join(' ')).toContain(oid)
  expect(error).not.toHaveBeenCalled()

  mocks.call.mockResolvedValueOnce(
    okFixture('report-old-runtime', {
      message: { id: 'msg-second' },
      lifecycle: { action: 'completed' }
    })
  )
  await main(command, '/synthetic-client-cwd')
  expect(error).toHaveBeenCalledWith(
    'No Run review commit was recorded. The worker completion is unchanged.'
  )
  expect(process.exitCode ?? 0).toBe(0)
})
