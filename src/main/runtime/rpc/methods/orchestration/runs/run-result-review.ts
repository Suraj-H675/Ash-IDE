import { isAbsolute } from 'node:path'
import {
  isRepoOnCatalogHost,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../../../shared/execution-host'
import { waitForPromiseWithSignal } from '../../../../../../shared/abort-signal-reason'
import { isFolderRepo } from '../../../../../../shared/repo-kind'
import { splitWorktreeId } from '../../../../../../shared/worktree/id'
import type { RunResultReview } from '../../../../../../shared/orchestration-run-result'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { readRunResultEvidence } from '../../../../orchestration/run-result-evidence'
import {
  createRunResultGitReader,
  RunResultGitRefusal
} from '../../../../../git/source-control/run-result-git-reader'
import { readRunWorktreeIdentity } from '../../../../../git/worktrees/catalog/run-worktree-identity'
import { readWorktreeMetaForHost } from '../../../../../persistence/host-qualified-worktree-meta'

export async function reviewRunResult(
  runtime: Pick<OrcaRuntimeService, 'getOrchestrationDb' | 'requireStore'>,
  runId: string,
  into: string,
  signal?: AbortSignal
): Promise<RunResultReview> {
  const reportOnly = (reason: string): RunResultReview => ({ status: 'report-only', runId, reason })
  const db = runtime.getOrchestrationDb()
  const evidence = readRunResultEvidence(db, runId)
  if ('reason' in evidence) {
    return reportOnly(evidence.reason)
  }
  const target = splitWorktreeId(into)
  if (!target) {
    return reportOnly(
      'Choose the original checkout by its full worktree ID (see worktree list --json).'
    )
  }
  const store = (() => {
    try {
      return runtime.requireStore()
    } catch {
      return undefined
    }
  })()
  if (!store) {
    return reportOnly('The local workspace store is unavailable.')
  }
  const resolveDestination = () => {
    const matches = store.getRepos().filter((repo) => repo.id === target.repoId)
    const [repo] = matches
    return matches.length === 1 &&
      repo.path === target.worktreePath &&
      isAbsolute(repo.path) &&
      isRepoOnCatalogHost(repo) &&
      !isFolderRepo(repo)
      ? repo
      : undefined
  }
  const isOriginalSource = (source: (typeof evidence.sources)[number]) => {
    const location = splitWorktreeId(source.worktreeId)
    return (
      location?.repoId === target.repoId &&
      isAbsolute(location.worktreePath) &&
      location.worktreePath !== target.worktreePath &&
      readWorktreeMetaForHost(store, source.worktreeId, LOCAL_EXECUTION_HOST_ID)?.instanceId ===
        source.instanceId
    )
  }

  const destination = resolveDestination()
  if (!destination) {
    return reportOnly('Select the original checkout of one registered local Git repository.')
  }
  if (!evidence.sources.every(isOriginalSource)) {
    return reportOnly(
      'A worker is not in its original local worktree for the destination repository.'
    )
  }

  const deadline = AbortSignal.timeout(25_000)
  const reviewSignal = signal ? AbortSignal.any([deadline, signal]) : deadline
  const git = createRunResultGitReader(reviewSignal)

  const readWorkerCheckout = async (source: (typeof evidence.sources)[number]) => {
    // The path is from the durable worktree record, not the worker's report or command line.
    const location = splitWorktreeId(source.worktreeId)!
    const check = () =>
      waitForPromiseWithSignal(
        readRunWorktreeIdentity(destination.path, location.worktreePath),
        reviewSignal
      )
    const before = await check()
    if (!before || before.stamp !== source.physicalStamp) {
      throw new RunResultGitRefusal('A worker is no longer in its original physical checkout.')
    }
    const actual = await git.checkout(location.worktreePath)
    const after = await check()
    if (
      after?.stamp !== source.physicalStamp ||
      actual.root !== before.root ||
      actual.gitDir !== before.gitDir ||
      actual.commonDir !== before.commonDir
    ) {
      throw new RunResultGitRefusal('A worker is no longer in its original physical checkout.')
    }
    return actual
  }

  try {
    const targetCheckout = await git.checkout(destination.path)
    const sources: {
      source: (typeof evidence.sources)[number]
      checkout: typeof targetCheckout
    }[] = []
    for (const source of evidence.sources) {
      reviewSignal.throwIfAborted()
      const checkout = await readWorkerCheckout(source)
      if (
        checkout.oid !== source.oid ||
        checkout.commonDir !== targetCheckout.commonDir ||
        checkout.gitDir === targetCheckout.gitDir ||
        checkout.root === targetCheckout.root
      ) {
        return reportOnly(
          'A worker checkout no longer matches its reported commit in this repository.'
        )
      }
      if (
        sources.some(
          (prior) =>
            prior.checkout.root === checkout.root || prior.checkout.gitDir === checkout.gitDir
        )
      ) {
        return reportOnly('Run results share a checkout; individual results cannot be verified.')
      }
      sources.push({ source, checkout })
    }

    // --independent returns the observed maximal candidates, never a synthesized merge.
    const tip = await git.uniqueTip(
      targetCheckout.root,
      sources.map(({ source }) => source.oid)
    )
    if (!tip) {
      return reportOnly(
        'No reported commit contains all Run results. Review the worker branches separately.'
      )
    }
    if (tip === targetCheckout.oid) {
      return reportOnly('The destination already contains this exact result.')
    }
    if (!(await git.contains(targetCheckout.root, targetCheckout.oid, tip))) {
      return reportOnly('The destination cannot fast-forward to the verified reported result.')
    }
    const paths = await git.paths(targetCheckout.root, targetCheckout.oid, tip)

    // Recheck after the async read. This is a review snapshot, not a lock or an approval token.
    const evidenceStillCurrent = () => {
      const current = readRunResultEvidence(db, runId)
      return (
        !('reason' in current) &&
        JSON.stringify(current.sources) === JSON.stringify(evidence.sources) &&
        !!resolveDestination() &&
        evidence.sources.every(isOriginalSource)
      )
    }
    if (!evidenceStillCurrent()) {
      return reportOnly(
        'The Run or checkout selection changed while the result was being reviewed. Try again.'
      )
    }
    const registrations = await git.registered(targetCheckout.root)
    for (const { expected, main, read } of [
      ...sources.map(({ checkout, source }) => ({
        expected: checkout,
        main: false,
        read: () => readWorkerCheckout(source)
      })),
      { expected: targetCheckout, main: true, read: () => git.checkout(destination.path) }
    ]) {
      const matching = registrations.filter((candidate) => candidate.path === expected.root)
      const row = matching[0]
      if (
        matching.length !== 1 ||
        row.isBare ||
        row.prunable ||
        row.isSparse ||
        row.isMainWorktree !== main ||
        row.head !== expected.oid ||
        row.branch !== expected.branch ||
        JSON.stringify(await read()) !== JSON.stringify(expected)
      ) {
        return reportOnly('A checkout moved while the result was being reviewed. Try again.')
      }
    }
    if (!evidenceStillCurrent()) {
      return reportOnly(
        'The Run or checkout selection changed while the result was being reviewed. Try again.'
      )
    }

    return {
      status: 'verified',
      runId,
      destination: { worktreeId: into, branch: targetCheckout.branch, oid: targetCheckout.oid },
      results: sources.map(({ source: { taskId, dispatchId, worktreeId, oid } }) => ({
        taskId,
        dispatchId,
        worktreeId,
        oid
      })),
      tip,
      paths
    }
  } catch (error) {
    return reportOnly(
      error instanceof RunResultGitRefusal
        ? error.message
        : signal?.aborted
          ? 'Run result review was cancelled.'
          : deadline.aborted
            ? 'Run result review took too long to verify completely.'
            : 'Git could not verify the exact local checkouts and commits. No result was proposed.'
    )
  }
}
