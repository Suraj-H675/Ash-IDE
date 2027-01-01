import type { UISlice, UISliceGet, UISliceSet } from './ui-slice-contract'
import { findPrevLiveNonTaskStackHistoryIndex } from '../worktree-nav-history'
import { hasFeatureInteraction } from '../../../../../shared/feature-interactions'
import {
  restoreAvailableDefaultTaskProvider,
  resolveVisibleTaskProvider
} from '../../../../../shared/task-providers'
import {
  defaultAshTaskPageSource,
  normalizeAshTaskPageSources
} from '@/components/task-page/ash-task-page-source-policy'
import { getLocalPreflightContext, localPreflightContextKey } from '@/lib/local-preflight-context'
import { PER_REPO_FETCH_LIMIT } from '../../../../../shared/work-items'
import { isGitRepoKind } from '../../../../../shared/repo-kind'
import { presetToQuery } from './ui-slice-hydration-sanitizers'

export function createUiTaskActions(set: UISliceSet, get: UISliceGet): Partial<UISlice> {
  return {
    activeView: 'terminal',
    previousViewBeforeTasks: 'terminal',
    previousViewBeforeSettings: 'terminal',
    previousViewBeforeActivity: 'terminal',
    previousViewBeforeAutomations: 'terminal',
    previousViewBeforeSpace: 'terminal',
    previousViewBeforeSkills: 'terminal',
    pendingSkillShareId: null,
    pendingSkillsSharedView: false,
    previousViewBeforeArtifacts: 'terminal',
    // Hydration already maps this legacy destination to terminal; reject new desktop navigation too.
    setActiveView: (view) => set({ activeView: view === 'mobile' ? 'terminal' : view }),
    taskPageData: {},
    taskResumeState: undefined,
    taskListPosition: null,
    githubTaskDrawerWorkItem: null,
    newWorkspaceDraft: null,
    openTaskPage: (data = {}, options = {}) => {
      if (options.recordTasksInteraction !== false) {
        const wasTasksPreviouslyInteracted = hasFeatureInteraction(
          get().featureInteractions,
          'tasks'
        )
        set((state) => ({
          contextualTourNavigationInteractionSnapshot: {
            ...state.contextualTourNavigationInteractionSnapshot,
            tasks: wasTasksPreviouslyInteracted
          }
        }))
        get().recordFeatureInteraction?.('tasks')
      }
      if (data.openGitHubWorkItem) {
        get().recordFeatureInteraction?.('github-tasks')
      }
      if (data.openGitLabWorkItem) {
        get().recordFeatureInteraction?.('gitlab-tasks')
      }
      if (data.openLinearIssue) {
        get().recordFeatureInteraction?.('linear-tasks')
      }
      if (data.openJiraIssue) {
        get().recordFeatureInteraction?.('jira-tasks')
      }
      // Why: record a Tasks visit in shared back/forward history; all task-source variants collapse to one deduped 'tasks' entry.
      const detailEntry = data.openGitHubWorkItem
        ? ({
            kind: 'task-detail',
            source: 'github',
            workItem: data.openGitHubWorkItem,
            sourceContext: data.openGitHubSourceContext,
            initialTab: data.openGitHubInitialTab
          } as const)
        : data.openGitLabWorkItem
          ? ({
              kind: 'task-detail',
              source: 'gitlab',
              workItem: data.openGitLabWorkItem,
              sourceContext: data.openGitLabSourceContext
            } as const)
          : data.openLinearIssue
            ? ({
                kind: 'task-detail',
                source: 'linear',
                issue: data.openLinearIssue,
                sourceContext: data.openLinearSourceContext
              } as const)
            : data.openJiraIssue
              ? ({
                  kind: 'task-detail',
                  source: 'jira',
                  issue: data.openJiraIssue,
                  sourceContext: data.openJiraSourceContext
                } as const)
              : null
      const currentEntry = get().worktreeNavHistory[get().worktreeNavHistoryIndex]
      const currentIsTaskStack =
        currentEntry === 'tasks' ||
        (typeof currentEntry === 'object' && currentEntry.kind === 'task-detail')
      if (!detailEntry || !currentIsTaskStack) {
        get().recordViewVisit('tasks')
      }
      if (detailEntry) {
        get().recordViewVisit(detailEntry)
      }
      set((state) => ({
        activeView: 'tasks',
        previousViewBeforeTasks:
          state.activeView === 'tasks' ? state.previousViewBeforeTasks : state.activeView,
        taskPageData: data
      }))
      // Warm work-item SWR cache during first render so the page effect joins it (~300–800ms saved).
      const state = get()
      const preferredVisibleTaskProviders = normalizeAshTaskPageSources(
        state.settings?.visibleTaskProviders
      )
      const defaultTaskSource = defaultAshTaskPageSource(
        state.settings?.defaultTaskSource,
        preferredVisibleTaskProviders
      )
      const preflightStatusCurrent =
        state.preflightStatusContextKey ===
        localPreflightContextKey(getLocalPreflightContext(state))
      const visibleTaskProviders = restoreAvailableDefaultTaskProvider(
        preferredVisibleTaskProviders,
        {
          gitlabInstalled:
            preflightStatusCurrent && state.preflightStatus?.glab?.installed === true,
          linearConnected: false
        },
        defaultTaskSource
      )
      const resolvedSource = resolveVisibleTaskProvider(
        data.taskSource ?? defaultTaskSource,
        visibleTaskProviders
      )
      const resolvedMode = state.taskResumeState?.githubMode ?? 'items'
      if (resolvedSource === 'github' && resolvedMode === 'items') {
        const eligibleRepos = state.repos.filter((repo) => isGitRepoKind(repo) && repo.path)
        const selectedRepos = (() => {
          const preferred = data.preselectedRepoId
          if (preferred) {
            const repo = eligibleRepos.find((r) => r.id === preferred)
            return repo ? [repo] : []
          }
          const persisted = state.settings?.defaultRepoSelection
          if (Array.isArray(persisted)) {
            const selected = eligibleRepos.filter((repo) => persisted.includes(repo.id))
            if (selected.length > 0) {
              return selected
            }
          }
          return eligibleRepos
        })()

        const resume = state.taskResumeState
        const defaultPreset = state.settings?.defaultTaskViewPreset ?? 'all'
        // Why: must match the query TaskPage's resume effect mounts with, else the warm cache key misses and prefetch is wasted.
        const query =
          resume?.githubItemsPreset === null
            ? (resume.githubItemsQuery ?? '').trim()
            : presetToQuery(resume?.githubItemsPreset ?? defaultPreset)
        for (const repo of selectedRepos) {
          state.prefetchWorkItems(repo.id, repo.path, PER_REPO_FETCH_LIMIT, query, {
            sourceContext:
              data.openGitHubSourceContext?.provider === 'github' &&
              data.openGitHubSourceContext.repoId === repo.id
                ? data.openGitHubSourceContext
                : null
          })
        }
      }
    },
    setTaskResumeState: (updates) =>
      set((s) => {
        const next = { ...s.taskResumeState, ...updates }
        window.api.ui.set({ taskResumeState: next }).catch(console.error)
        return { taskResumeState: next }
      }),
    setTaskListPosition: (taskListPosition) => set({ taskListPosition }),
    setGithubTaskDrawerWorkItem: (item) => set({ githubTaskDrawerWorkItem: item }),
    closeTaskPage: () =>
      set((state) => {
        // Leaving Tasks must rewind its parked history entry or Back/Forward does nothing; retain index zero if alone.
        const currentEntry = state.worktreeNavHistory[state.worktreeNavHistoryIndex]
        let nextHistoryIndex = state.worktreeNavHistoryIndex
        if (
          currentEntry === 'tasks' ||
          (typeof currentEntry === 'object' && currentEntry.kind === 'task-detail')
        ) {
          const prev = findPrevLiveNonTaskStackHistoryIndex(state)
          if (prev !== null) {
            nextHistoryIndex = prev
          } else if (typeof currentEntry === 'object' && state.worktreeNavHistory[0] === 'tasks') {
            nextHistoryIndex = 0
          }
        }
        return {
          activeView: state.previousViewBeforeTasks,
          taskPageData: {},
          githubTaskDrawerWorkItem: null,
          worktreeNavHistoryIndex: nextHistoryIndex
        }
      })
  }
}
