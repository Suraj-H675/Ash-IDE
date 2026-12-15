import { expect, it, vi } from 'vitest'
import { fixture } from './profile-state-delayed-authority-fixture'
import { TEST_LEAF_1, TEST_LEAF_2 } from '../persistence-session-fixtures'
import {
  isTerminalLeafMoveRequest,
  type TerminalLeafMoveRequest
} from '../../../shared/workspace-layout/terminal-leaf-move'
import { makePaneKey } from '../../../shared/workspace-layout/stable-pane-id'
import { installPtyLeafMoveIpcHandler } from '../../ipc/pty/ipc/leaf-move'

const { register } = vi.hoisted(() => ({ register: vi.fn() }))
vi.mock('../../ipc/pty/pty-host-bindings', () => ({
  getPtyIpc: () => ({ handle: register })
}))

function invokeDetach() {
  const [name, listener] = register.mock.lastCall ?? []
  expect(name).toBe('pty:moveLeafToNewTab')
  return (request: TerminalLeafMoveRequest, stamp?: unknown) =>
    listener({ sender: { id: 1 } }, request, stamp)
}

vi.mock('../../telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../telemetry/cohort-classifier', () => ({
  getCohortAtEmit: () => ({ nth_repo_added: 2 })
}))
vi.mock('../../ssh/config/ssh-config-parser', () => ({
  loadUserSshConfig: () => ({ hosts: [] }),
  sshConfigHostsToTargets: () => []
}))

const worktreeId = 'repo-local::/fixture/local'
const sourceTabId = 'fixture-move-source'
const targetTabId = 'fixture-move-target'
const pane = { worktreeId, tabId: sourceTabId, leafId: TEST_LEAF_1 }
const incumbent = { ...pane, ptyId: 'fixture-terminal-id', incarnationId: 'incumbent-A' }
const siblingPty = 'fixture-sibling-terminal'
const sourceKey = makePaneKey(sourceTabId, TEST_LEAF_1)
const targetKey = makePaneKey(targetTabId, TEST_LEAF_1)

it.each([
  'unchanged incumbent',
  'replacement different PTY ID',
  'replacement reused PTY ID',
  'legacy replacement reused PTY ID',
  'fresh action for replacement'
] as const)('fences only the explicitly stamped local detach (%s)', async (mode) => {
  const { store, readState } = await fixture()
  installPtyLeafMoveIpcHandler({ store })
  expect(await store.persistPtyBinding(incumbent)).toBe(true)
  expect(
    await store.persistPtyBinding({
      ...incumbent,
      ptyId: siblingPty,
      leafId: TEST_LEAF_2,
      incarnationId: 'sibling'
    })
  ).toBe(true)
  const original = readState().workspaceSession
  expect(original.terminalPtyIncarnationsByPaneKey[sourceKey]).toBe(incumbent.incarnationId)
  expect(original.terminalLayoutsByTabId[sourceTabId].ptyIdsByLeafId[TEST_LEAF_2]).toBe(siblingPty)
  const sentByOriginal: TerminalLeafMoveRequest = Object.freeze({
    worktreeId,
    sourceTabId,
    targetTabId,
    leafId: TEST_LEAF_1,
    ptyId: original.terminalLayoutsByTabId[sourceTabId].ptyIdsByLeafId[TEST_LEAF_1]
  })
  expect(isTerminalLeafMoveRequest(sentByOriginal)).toBe(true)
  expect(sentByOriginal.ptyId).toBe(incumbent.ptyId)

  let current = incumbent
  if (mode !== 'unchanged incumbent') {
    expect(
      await store.retirePtyBinding(incumbent, undefined, {
        incarnationId: incumbent.incarnationId
      })
    ).toBe(true)
    const retired = readState().workspaceSession
    expect(retired.terminalPtyIncarnationsByPaneKey[sourceKey]).toBeUndefined()
    expect(retired.terminalLayoutsByTabId[sourceTabId].ptyIdsByLeafId[TEST_LEAF_1]).toBeUndefined()

    current = {
      ...incumbent,
      ptyId: mode === 'replacement different PTY ID' ? 'fixture-terminal-other' : incumbent.ptyId,
      incarnationId: 'successor-B'
    }
    expect(await store.persistPtyBinding({ ...current, mayCreate: false })).toBe(true)
    // Unlike the move wire shape, the real retirement operation can independently reject A's stamp.
    expect(
      await store.retirePtyBinding(incumbent, undefined, {
        incarnationId: incumbent.incarnationId
      })
    ).toBe(false)
  }
  const beforeDispatch = readState().workspaceSession
  expect(beforeDispatch.terminalPtyIncarnationsByPaneKey[sourceKey]).toBe(current.incarnationId)
  expect(beforeDispatch.terminalLayoutsByTabId[sourceTabId].ptyIdsByLeafId[TEST_LEAF_1]).toBe(
    current.ptyId
  )
  expect(beforeDispatch.terminalLayoutsByTabId[targetTabId]).toBeUndefined()

  // Dispatch through the actual registered handler; Electron sender is a test double.
  const decision =
    mode === 'legacy replacement reused PTY ID'
      ? await invokeDetach()(sentByOriginal)
      : await invokeDetach()(
          sentByOriginal,
          mode === 'fresh action for replacement' ? current.incarnationId : incumbent.incarnationId
        )
  const afterDispatch = readState().workspaceSession
  expect(afterDispatch.terminalLayoutsByTabId[sourceTabId].ptyIdsByLeafId[TEST_LEAF_2]).toBe(
    siblingPty
  )
  if (mode === 'replacement different PTY ID' || mode === 'replacement reused PTY ID') {
    expect(decision).toEqual({ status: 'refused', reason: 'pty_mismatch' })
    expect(afterDispatch.terminalLayoutsByTabId[targetTabId]).toBeUndefined()
    expect(afterDispatch.terminalPtyIncarnationsByPaneKey[sourceKey]).toBe(current.incarnationId)
  } else {
    // Legacy (unstamped) callers and the current explicit owner retain their normal behavior.
    expect(decision).toEqual({ status: 'moved', ptyId: incumbent.ptyId })
    expect(afterDispatch.terminalLayoutsByTabId[targetTabId].root).toEqual({
      type: 'leaf',
      leafId: TEST_LEAF_1
    })
    expect(afterDispatch.terminalPtyIncarnationsByPaneKey[targetKey]).toBe(current.incarnationId)
    expect(afterDispatch.terminalPtyIncarnationsByPaneKey[sourceKey]).toBeUndefined()
  }
})

it('refuses malformed or dormant stamped detaches before asking the store to move', async () => {
  const { store } = await fixture()
  const move = vi.spyOn(store, 'moveTerminalLeafToNewTab')
  installPtyLeafMoveIpcHandler({ store })
  const request = {
    worktreeId,
    sourceTabId,
    targetTabId,
    leafId: TEST_LEAF_1,
    ptyId: incumbent.ptyId
  }
  const invoke = invokeDetach()
  await expect(invoke(request, 73)).resolves.toEqual({
    status: 'refused',
    reason: 'invalid_request'
  })
  await expect(invoke({ ...request, ptyId: null }, incumbent.incarnationId)).resolves.toEqual({
    status: 'refused',
    reason: 'invalid_request'
  })
  expect(move).not.toHaveBeenCalled()
})
