import type { BrowserWindow } from 'electron'
import { mkdtemp, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Store } from '../../persistence/loading-store/store'
import { removeTree } from '../../../shared/windows-transient-lock-removal'
import { registerRepoCreationHandlers } from './repo-creation-handlers'
import { RuntimeRepositoryRegistrationController } from '../../runtime/repositories/runtime-repository-registration-controller'
import { partialRuntimeStore } from '../../runtime/orca-runtime-tests/runtime-store-partial-fixture'

type CreateArgs = { parentPath: string; name: string; kind: 'git' | 'folder' }
const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (_event: unknown, args: CreateArgs) => Promise<unknown>>(),
  git: vi.fn<(args: string[], options: { cwd: string; hostGit?: boolean }) => Promise<unknown>>(),
  inspect: vi.fn(),
  addRepo: vi.fn()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (_event: unknown, args: CreateArgs) => Promise<unknown>) =>
      fixture.handlers.set(channel, handler)
  }
}))
vi.mock('../../git/runner', () => ({ gitExecFileAsync: fixture.git }))
vi.mock('../../git/command-runner/git-exec-file', () => ({ gitExecFileAsync: fixture.git }))
vi.mock('../../git/repo', () => ({ inspectGitRepoForRegistrationAsync: fixture.inspect }))
vi.mock('../../git/repo-detection', () => ({ inspectGitRepoForRegistrationAsync: fixture.inspect }))
vi.mock('../../git/command-runner/windows-host-git-environment', () => ({
  awaitWindowsHostGitEnvironmentReady: vi.fn()
}))
vi.mock('../../repository-icons/repo-icon-autodetect', () => ({
  detectRepoIconAndUpstream: async () => ({})
}))
vi.mock('../../workspaces/creation/worktree-root-preparation', () => ({
  prepareLocalWorktreeRootForRepo: async () => {}
}))
vi.mock('../worktrees/removal/registered-worktree-roots-cache', () => ({
  invalidateAuthorizedRootsCache: () => {}
}))
vi.mock('./repo-added-telemetry', () => ({ emitRepoAdded: () => {} }))
vi.mock('./repos-changed-notification', () => ({ notifyReposChanged: () => {} }))
vi.mock('./local-repo-registration', () => ({ addLocalRepoFromPath: vi.fn() }))

let root: string
let target: string
let invokeCreate: (args: CreateArgs) => Promise<unknown>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ash-repo-create-'))
  target = join(root, 'project')
  fixture.handlers.clear()
  fixture.git.mockReset()
  fixture.inspect.mockReset()
  fixture.addRepo.mockReset()
})
afterEach(async () => {
  await removeTree(root)
})

async function create(kind: CreateArgs['kind'] = 'git', name = 'project') {
  return invokeCreate({ parentPath: root, name, kind })
}

async function createGitMarker(cwd: string) {
  await mkdir(join(cwd, '.git'))
  await writeFile(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n')
}

function assertGitTarget(options: { cwd: string; hostGit?: boolean }) {
  expect(options).toMatchObject({ cwd: target, hostGit: true })
}

describe.each(['desktop IPC', 'runtime registration'] as const)('%s', (surface) => {
  beforeEach(() => {
    if (surface === 'runtime registration') {
      const store = partialRuntimeStore({ getRepos: () => [], addRepo: fixture.addRepo })
      const controller = new RuntimeRepositoryRegistrationController({
        getStore: () => store,
        invalidateResolvedWorktrees: () => {},
        invalidateWorktreeScan: () => {},
        notifyReposChanged: () => {}
      })
      invokeCreate = ({ parentPath, name, kind }) => controller.create(parentPath, name, kind)
      return
    }
    registerRepoCreationHandlers(
      {} as BrowserWindow,
      {
        getRepos: () => [],
        addRepo: fixture.addRepo
      } as unknown as Store
    )
    const handler = fixture.handlers.get('repos:create')
    if (!handler) {
      throw new Error('Missing repos:create handler')
    }
    invokeCreate = (args) => handler(null, args)
  })

  it('preserves files arriving in a new project during a failed Git initialization', async () => {
    fixture.git.mockImplementationOnce(async (args, options) => {
      expect(args).toEqual(['init'])
      assertGitTarget(options)
      await writeFile(join(target, 'user.txt'), 'external editor bytes')
      await createGitMarker(target)
      throw new Error('synthetic init failure')
    })
    const result = await create()
    expect(result).toMatchObject({
      errorCode: 'gitInitFailed',
      errorDetail: 'synthetic init failure'
    })
    expect(await readFile(join(target, 'user.txt'), 'utf8')).toBe('external editor bytes')
    expect(await readFile(join(target, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n')
    expect(fixture.git).toHaveBeenCalledTimes(1)
    expect(fixture.addRepo).not.toHaveBeenCalled()
    expect(result).toMatchObject({ error: expect.stringContaining('The folder was kept') })
  })

  it('preserves work from another writer when the initial commit fails for missing author identity', async () => {
    fixture.git.mockImplementationOnce(async (args, options) => {
      expect(args).toEqual(['init'])
      assertGitTarget(options)
      await createGitMarker(target)
    })
    fixture.git.mockImplementationOnce(async (args, options) => {
      expect(args).toEqual(['commit', '--allow-empty', '-m', 'Initial commit'])
      assertGitTarget(options)
      await writeFile(join(target, 'notes.txt'), 'saved while Git waited')
      throw new Error('Please tell me who you are')
    })
    const result = await create()
    expect(result).toMatchObject({ errorCode: 'gitIdentityMissing' })
    expect(await readFile(join(target, 'notes.txt'), 'utf8')).toBe('saved while Git waited')
    expect(await readFile(join(target, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n')
    expect(fixture.git).toHaveBeenCalledTimes(2)
    expect(fixture.addRepo).not.toHaveBeenCalled()
    expect(result).toMatchObject({ error: expect.stringContaining('The folder was kept') })
  })

  it('preserves a replaced Git directory inside an initially empty existing folder on commit failure', async () => {
    await mkdir(target)
    fixture.git.mockImplementationOnce(async (_args, options) => {
      assertGitTarget(options)
      await createGitMarker(target)
    })
    fixture.git.mockImplementationOnce(async (_args, options) => {
      assertGitTarget(options)
      await rename(join(target, '.git'), join(target, 'original-git'))
      await mkdir(join(target, '.git'))
      await writeFile(join(target, '.git', 'foreign'), 'replacement metadata bytes')
      await writeFile(join(target, 'user.txt'), 'existing folder bytes')
      throw new Error('synthetic commit failure')
    })
    const result = await create()
    expect(result).toMatchObject({
      errorCode: 'initialCommitFailed',
      errorDetail: 'synthetic commit failure'
    })
    expect(await readFile(join(target, '.git', 'foreign'), 'utf8')).toBe(
      'replacement metadata bytes'
    )
    expect(await readFile(join(target, 'original-git', 'HEAD'), 'utf8')).toBe(
      'ref: refs/heads/main\n'
    )
    expect(await readFile(join(target, 'user.txt'), 'utf8')).toBe('existing folder bytes')
    expect(fixture.addRepo).not.toHaveBeenCalled()
    expect(result).toMatchObject({ error: expect.stringContaining('The folder was kept') })
  })

  it.each(['folder', 'git'] as const)(
    'registers an ordinary successful %s project',
    async (kind) => {
      fixture.git.mockImplementationOnce(async (args, options) => {
        expect(args).toEqual(['init'])
        assertGitTarget(options)
        await createGitMarker(target)
      })
      fixture.git.mockImplementationOnce(async (args, options) => {
        expect(args).toEqual(['commit', '--allow-empty', '-m', 'Initial commit'])
        assertGitTarget(options)
      })
      fixture.inspect.mockResolvedValue({ rootPath: target })
      const result = await create(kind)
      expect(result).toMatchObject({ repo: { path: target, kind, displayName: 'project' } })
      expect(fixture.addRepo).toHaveBeenCalledOnce()
      expect(fixture.git).toHaveBeenCalledTimes(kind === 'git' ? 2 : 0)
    }
  )

  it('refuses a nonempty folder without touching its bytes or starting Git', async () => {
    await mkdir(target)
    await writeFile(join(target, 'existing.txt'), 'existing bytes')
    expect(await create()).toMatchObject({ errorCode: 'targetNotEmpty' })
    expect(await readFile(join(target, 'existing.txt'), 'utf8')).toBe('existing bytes')
    expect(fixture.git).not.toHaveBeenCalled()
    expect(fixture.addRepo).not.toHaveBeenCalled()
  })

  it('refuses traversal before starting Git or registering a project', async () => {
    expect(await create('git', '..')).toMatchObject({ errorCode: 'nameInvalid' })
    expect(fixture.git).not.toHaveBeenCalled()
    expect(fixture.addRepo).not.toHaveBeenCalled()
  })
})
