import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import type { FilesystemApi } from '../../../preload/api/filesystem-api'
import type { Repo } from '../../../shared/repo-types'
import { QUICK_OPEN_LISTING_MAX_RESULTS } from '../../../shared/quick-open-listing-limits'
import { createSenderScopedRequestCancellations } from '../sender-scoped-request-cancellation'
import { createFilesystemHandlerContext } from './filesystem-handler-context'
import { registerFilesystemSearchHandlers } from './filesystem-search-handlers'
import type { Store } from '../../persistence/loading-store/store'

type ListingArgs = Parameters<FilesystemApi['fs']['listFiles']>[0]

const { handle, spawnRipgrep } = vi.hoisted(() => ({ handle: vi.fn(), spawnRipgrep: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle } }))
vi.mock('../../ripgrep/bundled-ripgrep-spawn', () => ({ spawnBundledRipgrep: spawnRipgrep }))

function fixtureChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true)
  })
}

function publishingChild(paths: readonly string[]) {
  const child = fixtureChild()
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(paths.map((path) => `./${path}\0`).join('')))
    child.emit('close', 0, null)
  })
  return child
}

function senderEvent(id: number) {
  // The real cancellation registry consumes only this sender's ID and event-listener methods.
  return { sender: Object.assign(new EventEmitter(), { id }) } as unknown as IpcMainInvokeEvent
}

function registeredHandlers(rootPath: string) {
  const repo = { id: 'local-project', path: rootPath } satisfies Pick<Repo, 'id' | 'path'>
  // The ordinary authorization reads exactly this repository and settings subset.
  const store = { getRepos: () => [repo], getSettings: () => ({}) } as unknown as Store
  registerFilesystemSearchHandlers(
    createFilesystemHandlerContext(
      store,
      undefined,
      createSenderScopedRequestCancellations(),
      createSenderScopedRequestCancellations()
    )
  )
  return {
    list: handle.mock.calls.find(([channel]) => channel === 'fs:listFiles')?.[1] as (
      event: IpcMainInvokeEvent,
      args: ListingArgs
    ) => Promise<string[]>,
    cancel: handle.mock.calls.find(([channel]) => channel === 'fs:cancelListFiles')?.[1] as (
      event: IpcMainInvokeEvent,
      args: { requestToken: string }
    ) => void
  }
}

const roots: string[] = []
async function fixtureRoot() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ash-quick-open-cap.')))
  roots.push(base)
  const root = join(base, 'registered')
  await mkdir(root)
  return root
}

afterEach(async () => {
  handle.mockReset()
  spawnRipgrep.mockReset()
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

it('ranks a path after the actual inventory limit without changing registered exclusions', async () => {
  const rootPath = await fixtureRoot()
  const { list } = registeredHandlers(rootPath)
  const event = senderEvent(1)
  const paths = Array.from({ length: QUICK_OPEN_LISTING_MAX_RESULTS }, (_, i) => `file-${i}.txt`)
  const target = 'src/ZebraQuestNotebook.ts'
  // Deterministic stock rg protocol rather than imposing a filesystem traversal order on the test.
  spawnRipgrep.mockImplementation(() =>
    publishingChild([...paths, 'nested/ZebraQuestNotebook.ts', target])
  )
  const scope = {
    rootPath,
    includeIgnored: false,
    followSymlinks: false,
    excludePaths: [join(rootPath, 'nested')],
    requestToken: 'request'
  }

  const first = await list(event, { ...scope, maxResults: QUICK_OPEN_LISTING_MAX_RESULTS })
  expect(first).toHaveLength(QUICK_OPEN_LISTING_MAX_RESULTS)
  expect(first).not.toContain(target)
  await expect(list(event, { ...scope, searchQuery: 'zqn', maxResults: 3 })).resolves.toEqual([
    target
  ])
  for (const [args, options] of spawnRipgrep.mock.calls) {
    expect(args).not.toContain('--no-ignore')
    expect(args).not.toContain('--follow')
    expect(options.cwd).toBe(rootPath)
  }
})

it('does not fall back to another root and cancels a local ranked search from its own sender', async () => {
  const rootPath = await fixtureRoot()
  const { list, cancel } = registeredHandlers(rootPath)
  const owner = senderEvent(1)
  const stranger = senderEvent(2)
  const request = { rootPath, searchQuery: 'zqn', maxResults: 3, requestToken: 'request' }
  await expect(list(owner, { ...request, connectionId: 'remote' })).resolves.toEqual([])
  await expect(
    list(owner, { ...request, rootPath: join(rootPath, '..', 'other') })
  ).rejects.toThrow(/outside allowed directories/i)
  await expect(list(owner, { ...request, requestToken: undefined })).resolves.toEqual([])
  await expect(
    list(owner, { ...request, maxResults: QUICK_OPEN_LISTING_MAX_RESULTS })
  ).resolves.toEqual([])
  await expect(list(owner, { ...request, nameFilter: 'zqn' })).resolves.toEqual([])
  expect(spawnRipgrep).not.toHaveBeenCalled()

  const child = fixtureChild()
  spawnRipgrep.mockReturnValue(child)
  const pending = list(owner, request)
  const rejected = expect(pending).rejects.toThrow(/cancel/i)
  await vi.waitFor(() => expect(spawnRipgrep).toHaveBeenCalledTimes(1))
  cancel(stranger, { requestToken: request.requestToken })
  expect(child.kill).not.toHaveBeenCalled()
  cancel(owner, { requestToken: request.requestToken })
  await rejected
  expect(child.kill).toHaveBeenCalledTimes(1)
  expect(child.stdout.listenerCount('data')).toBe(0)
})

it('prefers an admitted colon filename over more than 50 fuzzy line-location alternatives', async () => {
  const rootPath = await fixtureRoot()
  const { list } = registeredHandlers(rootPath)
  const event = senderEvent(1)
  const rivals = Array.from({ length: 60 }, (_, i) => `0-foo-${i}.txt`)
  const literal = 'foo:12'
  spawnRipgrep.mockImplementation(() => publishingChild([literal, ...rivals]))
  const scope = { rootPath, includeIgnored: false, requestToken: 'request', maxResults: 51 }

  const ranked = await list(event, { ...scope, searchQuery: 'foo' })
  expect(ranked).toHaveLength(51)
  expect(ranked).not.toContain(literal)
  await expect(list(event, { ...scope, searchQuery: literal })).resolves.toEqual([literal])
  // Excluding the exact candidate must restore ordinary line parsing, not defeat the exclusion.
  await expect(
    list(event, { ...scope, searchQuery: literal, excludePaths: [join(rootPath, literal)] })
  ).resolves.toEqual(ranked)
})
