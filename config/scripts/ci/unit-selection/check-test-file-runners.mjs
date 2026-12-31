#!/usr/bin/env node
// Static gate: a checked-in test file that no runner collects passes vacuously, so every one must be collected.

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import ts from 'typescript-api'
import { parse } from 'yaml'

const exec = promisify(execFile)
const FOUNDATION = '.github/workflows/foundation.yml'
const VITEST = 'node_modules/vitest/vitest.mjs'
const VITEST_WRAPPER = 'config/scripts/test-runtime/execution-policy/run-vitest.mjs'
const UNIT_CONFIG = 'config/vitest.config.ts'
const BENCHMARK_CONFIG = 'config/vitest.agent-status-benchmark.config.ts'

export const TEST_RUNNERS = [
  { script: VITEST, config: UNIT_CONFIG },
  { script: VITEST_WRAPPER, config: UNIT_CONFIG },
  { script: VITEST, config: BENCHMARK_CONFIG }
]

const TEST_FILE_NAME = /\.(?:test|spec|e2e|bench)\.[cm]?[jt]sx?$/

const CODE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FRAMEWORK_IMPORT = /\bfrom\s+['"](?:vitest|node:test|@playwright\/test|bun:test)['"]/
const TEST_REGISTRATION =
  /^\s*(?:describe|it|test|suite|bench)(?:\.\w+)*(?:\([^)]*\))?\s*\(\s*[`'"]/m

export function isTestLike(file, source) {
  return (
    TEST_FILE_NAME.test(file) ||
    (TEST_FRAMEWORK_IMPORT.test(source) && TEST_REGISTRATION.test(source))
  )
}

// Keep the required groups in sync with foundation.yml. The workflow owns their file selectors.
const REQUIRED_FOUNDATION_TEST_STEPS = new Set([
  'Reject group/world-writable files in Linux packages',
  'Test retained Linux owned-browser build contracts',
  'Test the runner audit diagnostics',
  'Test the persistent runtime and provider boundaries',
  'Test Claude runtime-controller native PTY routing',
  'Test retained IPC registrations',
  'Test runtime-scoped WebSocket authentication and legacy mobile rejection',
  'Test excluded renderer startup capability gates',
  'Verify Ash package inputs and standalone local CLI'
])
const FOUNDATION_LANES = {
  'foundation-static': [
    'Verify source attribution and adapted file hashes',
    'Validate native Linux package QA harness syntax',
    'Verify deb and RPM installation and removal scripts in a private test root',
    'Reject group/world-writable files in Linux packages',
    'Test retained Linux owned-browser build contracts',
    'Verify retained desktop localization references',
    'Build retained workspace packages',
    'Verify runnable test collection',
    'Test the runner audit diagnostics',
    'Verify the packaged cross-version profile QA argument contract',
    'Check TypeScript projects'
  ],
  runtime: [
    'Build retained workspace packages',
    'Test the persistent runtime and provider boundaries',
    'Test Claude runtime-controller native PTY routing'
  ],
  'admission-ipc': [
    'Build retained workspace packages',
    'Verify RT-15 updater and desktop profile writer admission',
    'Test retained IPC registrations'
  ],
  'auth-renderer': [
    'Build retained workspace packages',
    'Test runtime-scoped WebSocket authentication and legacy mobile rejection',
    'Test editor external-change autosave and draft preservation',
    'Test excluded renderer startup capability gates'
  ],
  package: [
    'Build retained workspace packages',
    'Build the Ash CLI',
    'Build the Electron desktop bundle',
    'Verify Ash package inputs and standalone local CLI'
  ]
}
const FOUNDATION_LANE_IDS = Object.keys(FOUNDATION_LANES)
const FOUNDATION_CHECK_NAME = 'Source, types, CLI, and desktop bundle'
const FOUNDATION_GATE_NAME = 'Require every foundation lane'
const FOUNDATION_LANE_ENV = { CI: '1', NODE_OPTIONS: '--max-old-space-size=4096' }
const FOUNDATION_SETUP_STEPS = [
  'actions/checkout@v4',
  'pnpm/action-setup@v4',
  'actions/setup-node@v4',
  'Verify the pinned package manager',
  'Install exactly the reviewed lockfile'
]
const FOUNDATION_GATE_ENV = Object.fromEntries(
  FOUNDATION_LANE_IDS.map((id) => [
    id.toUpperCase().replaceAll('-', '_') + '_RESULT',
    "${{ needs['" + id + "'].result }}"
  ])
)
const FOUNDATION_GATE_COMMAND = Object.keys(FOUNDATION_GATE_ENV)
  .map((name) => 'test "$' + name + '" = success')
  .join('\n')

const FOUNDATION_AUDIT_STEP = 'Verify runnable test collection'
const FOUNDATION_AUDIT_COMMAND = 'pnpm run check:test-file-runners'
const FOUNDATION_VITEST_OPTIONS =
  /^--(?:pool=(?:forks|threads)|maxWorkers=\d+|no-file-parallelism)$/
const REPO_FILE = /^(?:[\w.-]+\/)+[\w.-]+$/
const NODE_TEST_FILE = /\.test\.[cm]?js$/
const UNSUPPORTED_TEST_COMMAND =
  /^[ \t]*(?:(?:(?:pnpm|npm|bun)\s+(?:exec\s+)?|(?:npx|bunx)\s+)?vitest|node\s+--test)(?:\s|$)/m

function validateAggregate(workflow, problems) {
  const jobs = workflow?.jobs ?? {}
  const gate = jobs.foundation
  if (
    !isDeepStrictEqual(Object.keys(jobs).sort(), ['foundation', ...FOUNDATION_LANE_IDS].sort()) ||
    !gate ||
    gate.name !== FOUNDATION_CHECK_NAME ||
    gate['runs-on'] !== 'ubuntu-24.04' ||
    gate['timeout-minutes'] !== 5 ||
    !isDeepStrictEqual(gate.needs, FOUNDATION_LANE_IDS) ||
    gate.if !== '${{ always() }}' ||
    Object.keys(gate).some(
      (key) => !['name', 'runs-on', 'timeout-minutes', 'needs', 'if', 'steps'].includes(key)
    )
  ) {
    problems.push('Missing or invalid foundation aggregate gate or lanes')
  }
  const step = gate?.steps?.[0]
  if (
    gate?.steps?.length !== 1 ||
    step?.name !== FOUNDATION_GATE_NAME ||
    !isDeepStrictEqual(step?.env, FOUNDATION_GATE_ENV) ||
    step?.run?.trim() !== FOUNDATION_GATE_COMMAND ||
    Object.keys(step ?? {}).some((key) => !['name', 'env', 'run'].includes(key))
  ) {
    problems.push('Disabled or unsupported foundation aggregate result check')
  }
}

function foundationLanes(workflow, problems) {
  validateAggregate(workflow, problems)
  if (
    !isDeepStrictEqual(workflow.permissions, { contents: 'read' }) ||
    workflow.defaults !== undefined ||
    workflow.env !== undefined
  ) {
    problems.push('Unexpected foundation workflow permissions, defaults or environment')
  }
  const jobs = workflow.jobs ?? {}
  const lanes = []
  const sharedSetup = jobs['foundation-static']?.steps?.slice(0, FOUNDATION_SETUP_STEPS.length)
  for (const id of FOUNDATION_LANE_IDS) {
    const job = jobs[id]
    if (!Array.isArray(job?.steps) || job.steps.length === 0) {
      problems.push('Missing foundation lane: ' + id)
      continue
    }
    if (
      job['runs-on'] !== 'ubuntu-24.04' ||
      job['timeout-minutes'] !== 50 ||
      !isDeepStrictEqual(job.env, FOUNDATION_LANE_ENV) ||
      Object.keys(job).some(
        (key) => !['name', 'runs-on', 'timeout-minutes', 'env', 'steps'].includes(key)
      )
    ) {
      problems.push(
        'Conditional or unsupported foundation lane cannot guarantee hosted tests: ' + id
      )
      continue
    }
    const setup = job.steps.slice(0, FOUNDATION_SETUP_STEPS.length)
    const signatures = setup.map((step) => step.uses ?? step.name)
    if (
      !isDeepStrictEqual(signatures, FOUNDATION_SETUP_STEPS) ||
      !isDeepStrictEqual(setup, sharedSetup) ||
      setup.some(
        (step) =>
          step.if !== undefined ||
          step['continue-on-error'] !== undefined ||
          step['working-directory'] !== undefined ||
          step.env !== undefined
      )
    ) {
      problems.push('Missing or inconsistent foundation lane setup: ' + id)
    }
    const steps = job.steps.slice(FOUNDATION_SETUP_STEPS.length)
    if (
      !isDeepStrictEqual(
        steps.map((step) => step.name),
        FOUNDATION_LANES[id]
      )
    ) {
      problems.push('Missing, duplicated or reordered foundation lane steps: ' + id)
    }
    if (
      steps.some(
        (step) =>
          Object.keys(step).some((key) => !['name', 'run'].includes(key)) ||
          typeof step.run !== 'string' ||
          !step.run.trim()
      )
    ) {
      problems.push('Disabled or unsupported foundation lane step: ' + id)
    }
    const packageBuild = job.steps.filter(
      (step) => step.name === 'Build retained workspace packages'
    )
    if (
      packageBuild.length !== 1 ||
      packageBuild[0].run !==
        'node config/scripts/workspace-package-build/build-workspace-packages.mjs'
    ) {
      problems.push('Missing or changed workspace package build: ' + id)
    }
    lanes.push([id, job])
  }
  return lanes
}

function* foundationCommands(source, problems) {
  const workflow = parse(source)
  const lanes = foundationLanes(workflow, problems)
  if (lanes.length === 0) {
    throw new Error(FOUNDATION + ' has no foundation lane steps')
  }

  // The auditor cannot certify hosted coverage if its own CI quality gate is removed or bypassed.
  const gates = lanes.flatMap(([id, job]) =>
    job.steps
      .filter((step) => step.name === FOUNDATION_AUDIT_STEP)
      .map((step) => ({ id, job, step }))
  )
  if (gates.length !== 1 || gates[0].id !== 'foundation-static') {
    problems.push(`Missing or duplicated foundation audit gate: ${FOUNDATION_AUDIT_STEP}`)
  } else {
    const { job, step: gate } = gates[0]
    const cwd =
      gate['working-directory'] ??
      job.defaults?.run?.['working-directory'] ??
      workflow.defaults?.run?.['working-directory'] ??
      '.'
    const shell = gate.shell ?? job.defaults?.run?.shell ?? workflow.defaults?.run?.shell
    if (
      gate.run?.trim() !== FOUNDATION_AUDIT_COMMAND ||
      gate.if !== undefined ||
      gate['continue-on-error'] !== undefined ||
      cwd !== '.' ||
      shell !== undefined
    ) {
      problems.push(`Disabled or unsupported foundation audit gate: ${FOUNDATION_AUDIT_STEP}`)
    }
  }

  const missing = new Set(REQUIRED_FOUNDATION_TEST_STEPS)
  for (const [, job] of lanes) {
    for (const step of job.steps) {
      const { name, run } = step
      missing.delete(name)
      const script = typeof run === 'string' ? run.replace(/\\\r?\n/g, '') : ''
      const commands = script
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => line.split(/\s+/))
      const tests = commands.filter(
        ([program, entry]) =>
          program === 'node' &&
          (entry === VITEST || entry === VITEST_WRAPPER || NODE_TEST_FILE.test(entry))
      )
      const unsupported = UNSUPPORTED_TEST_COMMAND.test(script)
      if (
        tests.length === 0 &&
        !REQUIRED_FOUNDATION_TEST_STEPS.has(name) &&
        !/^Test\b/.test(name) &&
        !unsupported
      ) {
        continue
      }

      const label = name ?? 'unnamed step'
      if (step.if !== undefined || step['continue-on-error'] !== undefined) {
        problems.push(`Conditional foundation test step: ${label}`)
        continue
      }
      const cwd =
        step['working-directory'] ??
        job.defaults?.run?.['working-directory'] ??
        workflow.defaults?.run?.['working-directory'] ??
        '.'
      const shell = step.shell ?? job.defaults?.run?.shell ?? workflow.defaults?.run?.shell
      // Only direct commands under the default shell can be credited without evaluating shell code.
      if (
        cwd !== '.' ||
        shell !== undefined ||
        unsupported ||
        tests.length === 0 ||
        !commands.every(
          ([program, ...args]) => program === 'node' && args.every((arg) => /^[\w./=-]+$/.test(arg))
        )
      ) {
        problems.push(`Unsupported foundation test step: ${label}`)
        continue
      }
      const balanced =
        step.env?.ORCA_BALANCE_UNIT_SHARDS ??
        job.env?.ORCA_BALANCE_UNIT_SHARDS ??
        workflow.env?.ORCA_BALANCE_UNIT_SHARDS
      for (const args of tests) {
        yield { args, balanced: String(balanced) === '1' }
      }
    }
  }
  for (const name of missing) {
    problems.push(`Missing required foundation test step: ${name}`)
  }
}

export function readFoundationCollection(source, listUnitFiles, sources) {
  const entries = new Set()
  const problems = []
  try {
    for (const { args, balanced } of foundationCommands(source, problems)) {
      const [, entry, mode, configFlag, config, ...rest] = args
      if (entry === VITEST || entry === VITEST_WRAPPER) {
        const selectors = rest.filter((arg) => !FOUNDATION_VITEST_OPTIONS.test(arg))
        if (
          mode !== 'run' ||
          configFlag !== '--config' ||
          config !== UNIT_CONFIG ||
          selectors.length === 0 ||
          selectors.some((arg) => !REPO_FILE.test(arg) || !TEST_FILE_NAME.test(arg))
        ) {
          problems.push(`Unsupported foundation Vitest command: ${args.join(' ')}`)
          continue
        }
        const discovered = listUnitFiles(entry, balanced)
        for (const file of selectors) {
          if (!sources.has(file) || !discovered?.has(file)) {
            problems.push(`Foundation Vitest selector does not select a test: ${file}`)
          } else {
            entries.add(file)
          }
        }
      } else if (args.length !== 2 || !REPO_FILE.test(entry)) {
        problems.push(`Unsupported foundation Node test command: ${args.join(' ')}`)
      } else if (!sources.has(entry)) {
        problems.push(`Foundation Node test is missing: ${entry}`)
      } else {
        entries.add(entry)
      }
    }
  } catch (error) {
    problems.push(error.message)
  }
  if (entries.size === 0) {
    problems.push('Foundation selects no hosted tests')
  }
  return { entries, problems }
}

export function findRunnerDrift(paths, readSource) {
  return paths.filter((file) => readSource(file) === null).map((file) => `${file} is missing`)
}

// Vite's default resolve.extensions, in its order; the unit config's aliases.
const RESOLVE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json']
const TS_SOURCE_TWINS = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
}
const IMPORT_ALIASES = [
  ['@renderer/', 'src/renderer/src/'],
  ['@/', 'src/renderer/src/']
]

// Why not ci-unit-dependency-graph: it keeps every plausible candidate, which cannot prove a run.
export function resolveRuntimeImport(importer, specifier, files) {
  const alias = IMPORT_ALIASES.find(([prefix]) => specifier.startsWith(prefix))
  const base = alias
    ? alias[1] + specifier.slice(alias[0].length)
    : specifier.startsWith('.')
      ? path.posix.join(path.posix.dirname(importer), specifier)
      : null
  if (base === null) {
    return null
  }
  const extension = path.posix.extname(base)
  const stem = base.slice(0, base.length - extension.length)
  const candidates = [
    base,
    ...(TS_SOURCE_TWINS[extension] ?? []).map((twin) => stem + twin),
    ...RESOLVE_EXTENSIONS.map((suffix) => base + suffix),
    ...RESOLVE_EXTENSIONS.map((suffix) => `${base}/index${suffix}`)
  ]
  return candidates.find((candidate) => files.has(candidate)) ?? null
}

const TYPESCRIPT_FILE = /\.[cm]?tsx?$/
const TRANSPILE_OPTIONS = {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ESNext,
  jsx: ts.JsxEmit.Preserve
}

function importsOf(file, source, files) {
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.map(({ fileName }) => resolveRuntimeImport(file, fileName, files))
    .filter((resolved) => resolved !== null)
}

// Transpile to match Vitest erasure of type-only/unused/typeof-import edges; verbatimModuleSyntax would add conservative false failures.
function runtimeImportsOf(file, source, files) {
  if (!TYPESCRIPT_FILE.test(file)) {
    return importsOf(file, source, files)
  }
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: TRANSPILE_OPTIONS,
    reportDiagnostics: false
  })
  return importsOf(file, outputText, files)
}

// A suite module (e.g. `Foo.case.spec.tsx`) is collected when a selected entry file imports it.
export function findUncollectedTestFiles(sources, selected) {
  const files = new Set(sources.keys())
  const candidates = [...files].filter(
    (file) => !selected.has(file) && isTestLike(file, sources.get(file))
  )
  // Only source edges reaching candidate tests need slower transpilation; other edges cannot collect them.
  const importers = new Map()
  for (const file of files) {
    for (const imported of importsOf(file, sources.get(file), files)) {
      importers.set(imported, (importers.get(imported) ?? new Set()).add(file))
    }
  }
  const reachesCandidate = new Set(candidates)
  for (const file of reachesCandidate) {
    for (const importer of importers.get(file) ?? []) {
      reachesCandidate.add(importer)
    }
  }
  const collected = new Set([...selected].filter((file) => reachesCandidate.has(file)))
  for (const file of collected) {
    for (const imported of runtimeImportsOf(file, sources.get(file), files)) {
      if (reachesCandidate.has(imported)) {
        collected.add(imported)
      }
    }
  }
  return candidates.filter((file) => !collected.has(file))
}

async function checkedInCodeSources(root) {
  // Include nonignored additions so the local check catches a new orphan before staging.
  const { stdout } = await exec(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    }
  )
  return new Map(
    stdout
      .split('\0')
      .filter((file) => CODE_FILE.test(file) && existsSync(path.join(root, file)))
      .map((file) => [file, readFileSync(path.join(root, file), 'utf8')])
  )
}

async function listVitestFiles(root, { script, config }, balanced) {
  // filesOnly loads the real projects and applies their filters without importing test modules.
  const directory = mkdtempSync(path.join(tmpdir(), 'ash-test-runner-audit-'))
  const output = path.join(directory, 'files.json')
  try {
    await exec(
      process.execPath,
      [script, 'list', '--config', config, '--filesOnly', `--json=${output}`],
      {
        cwd: root,
        env: {
          ...process.env,
          TMPDIR: directory,
          TEMP: directory,
          TMP: directory,
          ORCA_BALANCE_UNIT_SHARDS: balanced ? '1' : '0',
          ORCA_LOCAL_MODULE_CACHE: '0'
        },
        timeout: 30_000
      }
    )
    const files = JSON.parse(readFileSync(output, 'utf8')).map(({ file }) =>
      path.relative(root, file).split(path.sep).join('/')
    )
    if (!files.length) {
      throw new Error(`${config} selects no tests`)
    }
    return new Set(files)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function main(root) {
  const readSource = (file) => {
    const absolute = path.join(root, file)
    return existsSync(absolute) ? readFileSync(absolute, 'utf8') : null
  }
  const required = new Set([
    FOUNDATION,
    ...TEST_RUNNERS.flatMap(({ script, config }) => [script, config])
  ])
  const drift = findRunnerDrift([...required], readSource)
  const sources = await checkedInCodeSources(root)
  const workflow = readSource(FOUNDATION)
  const unit = new Set()
  const benchmark = new Set()
  const unitByScript = new Map()
  const balancedByScript = new Map()
  for (const runner of TEST_RUNNERS) {
    const { script, config } = runner
    if (readSource(script) === null || readSource(config) === null) {
      continue
    }
    try {
      const files = await listVitestFiles(root, runner, false)
      if (config === UNIT_CONFIG) {
        unitByScript.set(script, files)
        files.forEach((file) => unit.add(file))
        if (workflow?.includes('ORCA_BALANCE_UNIT_SHARDS')) {
          balancedByScript.set(script, await listVitestFiles(root, runner, true))
        }
      } else {
        files.forEach((file) => benchmark.add(file))
      }
    } catch (error) {
      drift.push(
        `${script} with ${config} could not list tests: ${error.stderr?.trim() || error.message}`
      )
    }
  }
  const { entries: hosted, problems } =
    workflow === null
      ? { entries: new Set(), problems: [] }
      : readFoundationCollection(
          workflow,
          (script, balanced) => (balanced ? balancedByScript : unitByScript).get(script),
          sources
        )
  drift.push(...problems)

  const selected = new Set([...unit, ...benchmark, ...hosted])
  const uncollected = findUncollectedTestFiles(sources, selected)
  for (const problem of drift) {
    console.error(`Runner list is out of date: ${problem}`)
  }
  for (const file of uncollected) {
    console.error(`No test runner collects ${file}`)
  }
  console.log(`Foundation CI selects ${hosted.size} test entry files.`)
  console.log(
    `Local Vitest selects ${[...unit].filter((file) => sources.has(file) && !hosted.has(file)).length} additional test entry files.`
  )
  for (const file of benchmark) {
    if (sources.has(file) && !hosted.has(file)) {
      console.log(`Manual benchmark: ${file}`)
    }
  }
  if (drift.length > 0 || uncollected.length > 0) {
    return 1
  }
  console.log('Every checked-in test file has a collection path.')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.cwd())
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
