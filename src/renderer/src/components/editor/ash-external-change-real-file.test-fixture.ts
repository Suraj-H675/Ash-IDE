import { useAppStore } from '@/store'
import { buildEditorExternalWatchEventHandler } from '@/hooks/editor-external-watch-event-reconciliation'
import { makeWorktree, TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'
import { readLocalFileContent } from '../../../../main/ipc/filesystem/filesystem-file-content-inspection'
import { writeLocalTextFileWithDiskPrecondition } from '../../../../main/ipc/filesystem/local-disk-write-precondition'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import type { FileWriteDiskPrecondition } from '../../../../shared/file-write-disk-precondition'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { act } from 'react'
import { expect, vi } from 'vitest'
import { notifyEditorExternalFileChange } from './autosave/editor-autosave'
import { clearSelfWrite, recordSelfWrite } from './external-changes/editor-self-write-registry'

export function openTestFileInWorkspace(options: {
  id: string
  path: string
  dir: string
  baseline: string
}): void {
  const { id, path, dir, baseline } = options
  useAppStore.setState(useAppStore.getInitialState(), true)
  useAppStore.setState({
    activeWorktreeId: 'wt-1',
    repos: [{ ...TEST_REPO, id: 'repo-1', path: dir }],
    worktreesByRepo: {
      'repo-1': [makeWorktree({ id: 'wt-1', repoId: 'repo-1', path: dir, hostId: 'local' })]
    },
    openFiles: [
      {
        id,
        filePath: path,
        relativePath: 'notes.txt',
        worktreeId: 'wt-1',
        language: 'plaintext',
        mode: 'edit',
        isDirty: false,
        lastKnownDiskSignature: getDiskBaselineSignature(baseline)
      }
    ]
  })
}

/** Send only this disposable path through the real main-process file methods. */
export function installFixtureFileBridge(path: string, onWriteAttempt: () => void): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      fs: {
        readFile: async ({ filePath }: { filePath: string }) => {
          expect(filePath).toBe(path)
          return readLocalFileContent(filePath)
        },
        writeFile: async ({
          filePath,
          content,
          diskPrecondition
        }: {
          filePath: string
          content: string
          diskPrecondition?: FileWriteDiskPrecondition
        }) => {
          expect(filePath).toBe(path)
          onWriteAttempt()
          return writeLocalTextFileWithDiskPrecondition(filePath, content, diskPrecondition)
        }
      }
    }
  })
}

export async function clickFixtureButton(host: ParentNode, label: string): Promise<void> {
  const button = [...host.querySelectorAll('button')].find(
    (node) => node.textContent?.trim() === label
  )
  expect(button).toBeDefined()
  await act(async () =>
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  )
}

export async function waitForFixtureText(
  container: ParentNode,
  testId: 'loaded' | 'comparison',
  expected: string
): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(container.querySelector(`[data-testid="${testId}"]`)?.textContent).toBe(expected)
  })
}

type FixtureWatchRoute =
  | 'watcher notice'
  | 'dirty file watcher'
  | 'self-write watcher'
  | 'self-move watcher'
  | 'delete watcher'
  | 'overflow watcher'

export async function deliverSecondFixtureConflict(
  dir: string,
  path: string,
  id: string,
  route: FixtureWatchRoute
): Promise<(() => Promise<void>) | undefined> {
  await writeFile(path, 'second external version\n')
  const { getState, setState } = useAppStore
  if (route === 'watcher notice') {
    await act(async () => {
      notifyEditorExternalFileChange({
        worktreeId: 'wt-1',
        worktreePath: dir,
        relativePath: 'notes.txt'
      })
    })
    return
  }
  const watcher = buildEditorExternalWatchEventHandler(() => ({
    worktreeId: 'wt-1',
    worktreePath: dir,
    connectionId: undefined,
    runtimeEnvironmentId: null
  }))
  const mark = vi.spyOn(getState(), 'setExternalMutation')
  const verify =
    route === 'self-write watcher' ? holdNextFixtureRead(() => readFile(path, 'utf8')) : undefined
  let ownsVerifier = Boolean(verify)
  try {
    await act(async () => {
      if (route === 'self-move watcher') {
        setState(({ openFiles }) => ({
          openFiles: openFiles.map((file) =>
            file.id === id
              ? { ...file, pendingSelfMoveEcho: { operationId: 'fixture-move', targetPath: path } }
              : file
          )
        }))
      }
      if (verify) {
        // Hold the production verification read while the older Reload is released.
        recordSelfWrite(path, 'saved before the external changes\n', null, Number.POSITIVE_INFINITY)
      }
      if (route === 'delete watcher') {
        await rm(path)
      }
      watcher.handleFsChanged({
        worktreePath: dir,
        events: [
          {
            kind:
              route === 'delete watcher'
                ? 'delete'
                : route === 'overflow watcher'
                  ? 'overflow'
                  : 'update',
            absolutePath: route === 'overflow watcher' ? dir : path
          }
        ]
      })
    })
    if (route === 'delete watcher') {
      await writeFile(path, 'second external version\n')
    }
    if (route === 'dirty file watcher') {
      expect(mark).toHaveBeenCalledWith(id, 'changed')
    } else {
      expect(mark).not.toHaveBeenCalled()
    }
    if (verify) {
      await verify.captured
      ownsVerifier = false
      return async () => {
        await act(async () => verify.release())
        clearSelfWrite(path)
      }
    }
    return undefined
  } finally {
    watcher.dispose()
    mark.mockRestore()
    if (ownsVerifier && verify) {
      await act(async () => verify.release())
      clearSelfWrite(path)
    }
  }
}

/** Capture disposable disk bytes at read time and choose when the renderer receives them. */
export function holdNextFixtureRead(disk: () => Promise<string>) {
  const captured = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.spyOn(window.api.fs, 'readFile').mockImplementationOnce(async () => {
    const content = await disk()
    captured.resolve()
    await release.promise
    return { content, isBinary: false }
  })
  return { captured: captured.promise, release: release.resolve }
}
