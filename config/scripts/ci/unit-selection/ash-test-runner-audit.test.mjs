import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import {
  findRunnerDrift,
  findUncollectedTestFiles,
  readFoundationCollection
} from './check-test-file-runners.mjs'

import {
  NODE_NATIVE_BUILD_TESTS,
  UNIT_DEFAULT_EXCLUDE,
  UNIT_EXCLUDE
} from './dependency-graph/ci-unit-files.mjs'

describe('test runner audit', () => {
  it('routes native Node test modules to the retained Linux reference gate, not Vitest', () => {
    const root = new URL('../../../../', import.meta.url)
    const workflow = readFileSync(new URL('.github/workflows/foundation.yml', root), 'utf8')
    const packageJson = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
    const sources = new Map(
      NODE_NATIVE_BUILD_TESTS.map((file) => [file, readFileSync(new URL(file, root), 'utf8')])
    )
    expect(NODE_NATIVE_BUILD_TESTS).toHaveLength(3)
    for (const file of NODE_NATIVE_BUILD_TESTS) {
      expect(sources.get(file)).toContain("from 'node:test'")
      expect(UNIT_DEFAULT_EXCLUDE).toContain(file)
      expect(UNIT_EXCLUDE).toContain(file)
    }
    expect(packageJson.scripts['test:linux:owned-browser-build']).toBe(
      NODE_NATIVE_BUILD_TESTS.map((file) => `node ${file}`).join(' && ')
    )
    const actual = readFoundationCollection(workflow, () => new Set(), sources)
    expect([...actual.entries]).toEqual(NODE_NATIVE_BUILD_TESTS)
    for (const file of NODE_NATIVE_BUILD_TESTS) {
      const missing = readFoundationCollection(
        workflow.replace(`node ${file}`, `node --check ${file}`),
        () => new Set(),
        sources
      )
      expect(findUncollectedTestFiles(sources, missing.entries)).toContain(file)
    }
  })

  it('ignores only the generated root lint-plugin copy, not tracked lint sources', () => {
    const cwd = new URL('../../../../', import.meta.url)
    const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
    const generated = git('check-ignore', '--no-index', '-v', '.anti-slop-plugin/index.ts')
    expect(generated.status).toBe(0)
    expect(generated.stdout).toMatch(/^\.gitignore:\d+:\/\.anti-slop-plugin\/\t/)

    const tracked = git('ls-files', '--', '.anti-slop-plugin')
    expect(tracked.status).toBe(0)
    expect(tracked.stdout).toBe('')

    for (const file of [
      'config/.anti-slop-plugin/index.ts',
      'config/oxlint-plugins/anti-slop-prefilter.mjs',
      'config/scripts/static-analysis/oxlint-contracts/sync-anti-slop-plugin.mjs'
    ]) {
      expect(git('check-ignore', '--no-index', file).status).toBe(1)
    }
  })

  it('follows a runtime re-export and flags fixtures without a collected caller', () => {
    const registrar = `import { it } from 'vitest'
export function register() {
  it('checks behavior', () => {})
}`
    const sources = new Map([
      ['src/selected.test.ts', `import { register } from './barrel'; register()`],
      ['src/barrel.ts', `export { register } from './registered.test-fixture'`],
      ['src/registered.test-fixture.ts', registrar],
      ['src/unselected.test-fixture.ts', registrar],
      ['src/unselected.spec.ts', registrar],
      ['src/unselected.ts', `import type { register } from './unselected.test-fixture'`]
    ])
    const selected = new Set(['src/selected.test.ts'])

    expect(findUncollectedTestFiles(sources, selected)).toEqual([
      'src/unselected.test-fixture.ts',
      'src/unselected.spec.ts'
    ])

    sources.set('src/barrel.ts', `export type { register } from './registered.test-fixture'`)
    expect(findUncollectedTestFiles(sources, selected)).toContain('src/registered.test-fixture.ts')
  })

  it('credits foundation only for direct Node execution and valid Vitest selectors', () => {
    const nodeFile = 'config/scripts/permissions.test.cjs'
    const unitFile = 'src/selected.test.ts'
    const excluded = 'src/manual.test.ts'
    const sources = new Map([
      [nodeFile, ''],
      [unitFile, ''],
      [excluded, '']
    ])
    const unit = new Set([unitFile, excluded])
    const balanced = new Set([unitFile])
    const listUnitFiles = (_script, usesBalancedConfig) => (usesBalancedConfig ? balanced : unit)
    const workflow = `jobs:
  foundation-static:
    runs-on: ubuntu-24.04
    timeout-minutes: 50
    env:
      CI: '1'
      NODE_OPTIONS: --max-old-space-size=4096
    steps:
      - run: node ${nodeFile}
      - run: |
          node node_modules/vitest/vitest.mjs run \\
            --config config/vitest.config.ts --pool=forks --maxWorkers=1 \\
            ${unitFile}
      - env:
          ORCA_BALANCE_UNIT_SHARDS: '1'
        run: node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts ${excluded}
      - run: node --check config/scripts/syntax-only.test.cjs
      - run: echo node config/scripts/echoed.test.cjs
      - if: false
        run: node config/scripts/disabled.test.cjs
      - run: |
          if false; then
            node config/scripts/skipped-by-shell.test.cjs
          fi
`

    const result = readFoundationCollection(workflow, listUnitFiles, sources)
    expect([...result.entries]).toEqual([nodeFile, unitFile])
    expect(result.problems).toContain(
      `Foundation Vitest selector does not select a test: ${excluded}`
    )

    const syntaxOnly = workflow.replace(`node ${nodeFile}`, `node --check ${nodeFile}`)
    const { entries } = readFoundationCollection(syntaxOnly, listUnitFiles, sources)
    expect(findUncollectedTestFiles(sources, new Set([...unit, ...entries]))).toEqual([nodeFile])
  })

  it('reports a missing config and a renamed foundation selector', () => {
    const config = 'config/vitest.agent-status-benchmark.config.ts'
    expect(findRunnerDrift([config], () => null)).toEqual([`${config} is missing`])
    const workflow = `jobs:
  foundation-static:
    runs-on: ubuntu-24.04
    timeout-minutes: 50
    env:
      CI: '1'
      NODE_OPTIONS: --max-old-space-size=4096
    steps:
      - run: node config/scripts/removed.test.cjs
      - run: node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts src/removed.test.ts
`
    const { entries, problems } = readFoundationCollection(workflow, () => new Set(), new Map())
    expect(entries.size).toBe(0)
    expect(problems).toEqual(
      expect.arrayContaining([
        'Foundation Node test is missing: config/scripts/removed.test.cjs',
        'Foundation Vitest selector does not select a test: src/removed.test.ts'
      ])
    )
  })
})

describe('foundation hosted test coverage', () => {
  const workflowSource = readFileSync(
    new URL('../../../../.github/workflows/foundation.yml', import.meta.url),
    'utf8'
  )
  const files = new Set(workflowSource.match(/[\w./-]+\.(?:test|spec|e2e|bench)\.[cm]?[jt]sx?\b/g))
  const sources = new Map([...files].map((file) => [file, '']))
  const auditStep = 'Test the runner audit diagnostics'
  const auditGate = 'Verify runnable test collection'
  const auditFile = 'config/scripts/ci/unit-selection/ash-test-runner-audit.test.mjs'
  const nodeFile =
    'config/scripts/desktop-distribution/linux/linux-package-file-permissions.test.cjs'

  it('collects the checked-in workflow’s direct Vitest and Node test commands', () => {
    const { entries, problems } = readFoundationCollection(workflowSource, () => files, sources)

    expect(problems).toEqual([])
    expect(entries.has(auditFile)).toBe(true)
    expect(entries.has(nodeFile)).toBe(true)
  })

  it.each([
    ['echo no tests run', 'Foundation selects no hosted tests'],
    ['pnpm exec vitest run src/missing.test.ts', 'Unsupported foundation test step']
  ])('rejects a workflow with only %s', (command, diagnostic) => {
    const workflow = stringify({
      jobs: {
        'foundation-static': {
          'runs-on': 'ubuntu-24.04',
          'timeout-minutes': 50,
          env: { CI: '1', NODE_OPTIONS: '--max-old-space-size=4096' },
          steps: [{ name: 'Replaced coverage', run: command }]
        }
      }
    })
    const { entries, problems } = readFoundationCollection(workflow, () => files, sources)

    expect(entries.size).toBe(0)
    expect(problems).toContain('Foundation selects no hosted tests')
    expect(problems.some((problem) => problem.includes(diagnostic))).toBe(true)
  })

  it('reports a removed mandatory test group while other foundation tests remain', () => {
    const workflow = parse(workflowSource)
    const job = workflow.jobs['foundation-static']
    job.steps = job.steps.filter(({ name }) => name !== auditStep)

    const { entries, problems } = readFoundationCollection(
      stringify(workflow),
      () => files,
      sources
    )
    expect(entries.has(nodeFile)).toBe(true)
    expect(entries.has(auditFile)).toBe(false)
    expect(problems).toContain(`Missing required foundation test step: ${auditStep}`)
  })

  it.each([
    ['removed', (steps) => steps.filter(({ name }) => name !== auditGate), 'Missing or duplicated'],
    [
      'silenced',
      (steps) =>
        steps.map((step) =>
          step.name === auditGate
            ? { ...step, run: 'pnpm run check:test-file-runners || true' }
            : step
        ),
      'Disabled or unsupported'
    ],
    [
      'made failure-tolerant',
      (steps) =>
        steps.map((step) =>
          step.name === auditGate ? { ...step, 'continue-on-error': true } : step
        ),
      'Disabled or unsupported'
    ]
  ])('rejects a %s CI audit gate', (_scenario, transform, diagnostic) => {
    const workflow = parse(workflowSource)
    workflow.jobs['foundation-static'].steps = transform(workflow.jobs['foundation-static'].steps)
    const { problems } = readFoundationCollection(stringify(workflow), () => files, sources)
    expect(problems).toContain(`${diagnostic} foundation audit gate: ${auditGate}`)
  })

  it.each([
    ['a pnpm Vitest wrapper', () => ({ run: `pnpm exec vitest run ${auditFile}` }), 'Unsupported'],
    ['a shell condition', (run) => ({ run: `if false; then\n${run}fi\n` }), 'Unsupported'],
    ['no test invocation', () => ({ run: 'node --version' }), 'Unsupported'],
    ['a step condition', () => ({ if: false }), 'Conditional']
  ])('reports drift when a mandatory group uses %s', (_scenario, change, reason) => {
    const workflow = parse(workflowSource)
    const step = workflow.jobs['foundation-static'].steps.find(({ name }) => name === auditStep)
    Object.assign(step, change(step.run))

    const { entries, problems } = readFoundationCollection(
      stringify(workflow),
      () => files,
      sources
    )
    expect(entries.has(nodeFile)).toBe(true)
    expect(entries.has(auditFile)).toBe(false)
    expect(problems).toContain(`${reason} foundation test step: ${auditStep}`)
  })

  it('does not credit tests from a conditional foundation lane', () => {
    const workflow = parse(workflowSource)
    workflow.jobs['foundation-static'].if = false

    const { entries, problems } = readFoundationCollection(
      stringify(workflow),
      () => files,
      sources
    )
    expect(entries.has(auditFile)).toBe(false)
    expect(entries.has(nodeFile)).toBe(false)
    expect(problems).toContain(
      'Conditional or unsupported foundation lane cannot guarantee hosted tests: foundation-static'
    )
  })

  it('rejects a mandatory test group with continue-on-error enabled', () => {
    const workflow = parse(workflowSource)
    workflow.jobs['foundation-static'].steps.find(({ name }) => name === auditStep)[
      'continue-on-error'
    ] = true
    const { problems } = readFoundationCollection(stringify(workflow), () => files, sources)
    expect(problems).toContain(`Conditional foundation test step: ${auditStep}`)
  })
  it.each([
    [
      'missing lane',
      (workflow) => {
        delete workflow.jobs.runtime
      }
    ],
    [
      'missing dependency',
      (workflow) => {
        workflow.jobs.foundation.needs.pop()
      }
    ],
    [
      'extra dependency',
      (workflow) => {
        workflow.jobs.foundation.needs.push('unreviewed')
      }
    ],
    [
      'conditional aggregate',
      (workflow) => {
        workflow.jobs.foundation.if = false
      }
    ],
    [
      'aggregate tolerates failure',
      (workflow) => {
        workflow.jobs.foundation['continue-on-error'] = true
      }
    ],
    [
      'aggregate shell changed',
      (workflow) => {
        workflow.jobs.foundation.steps[0].shell = 'sh'
      }
    ],
    [
      'aggregate result bypass',
      (workflow) => {
        workflow.jobs.foundation.steps[0].env.RUNTIME_RESULT = 'success'
      }
    ],
    [
      'aggregate check removed',
      (workflow) => {
        workflow.jobs.foundation.steps[0].run = 'echo success'
      }
    ],
    [
      'lane conditional',
      (workflow) => {
        workflow.jobs.runtime.if = false
      }
    ],
    [
      'lane tolerates failure',
      (workflow) => {
        workflow.jobs.runtime['continue-on-error'] = true
      }
    ],
    [
      'lane gains dependency',
      (workflow) => {
        workflow.jobs.runtime.needs = ['foundation-static']
      }
    ],
    [
      'lane runner changed',
      (workflow) => {
        workflow.jobs.runtime['runs-on'] = 'windows-2025'
      }
    ],
    [
      'lane environment changed',
      (workflow) => {
        workflow.jobs.runtime.env.CI = '0'
      }
    ],
    [
      'lane timeout changed',
      (workflow) => {
        workflow.jobs.runtime['timeout-minutes'] = 1
      }
    ],
    [
      'lane permissions changed',
      (workflow) => {
        workflow.jobs.runtime.permissions = { contents: 'write' }
      }
    ],
    [
      'lane setup removed',
      (workflow) => {
        workflow.jobs.runtime.steps.shift()
      }
    ],
    [
      'required step duplicated',
      (workflow) => {
        const steps = workflow.jobs.runtime.steps
        steps.push(steps.at(-1))
      }
    ],
    [
      'post-build order reversed',
      (workflow) => {
        const steps = workflow.jobs.package.steps
        const last = steps.pop()
        steps.splice(steps.length - 2, 0, last)
      }
    ],
    [
      'non-test gate bypassed',
      (workflow) => {
        const step = workflow.jobs['foundation-static'].steps.find(
          ({ name }) => name === 'Verify source attribution and adapted file hashes'
        )
        step.if = false
      }
    ]
  ])('fails closed when the foundation pipeline has %s', (_scenario, mutate) => {
    const workflow = parse(workflowSource)
    mutate(workflow)
    const { problems } = readFoundationCollection(stringify(workflow), () => files, sources)
    expect(problems.length).toBeGreaterThan(0)
  })
})
