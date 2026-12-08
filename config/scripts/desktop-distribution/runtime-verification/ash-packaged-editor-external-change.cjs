// ED-04 / WG-08: native Monaco + watcher + guarded autosave, using
// the lifecycle harness's disposable profile and private DevTools namespace.
// With a matching AppImage and its linux-unpacked sibling, use:
// ASH_TEST_EDITOR_EXTERNAL_CHANGE=1 bash run-linux-appimage-browser-owner-proof.sh \
//   <AppImage> <x11|wayland> <owned-mode-700-run-directory>
// The existing runner also exercises the browser and lifecycle journeys.
// Only the freshly created fixture profile has autosave enabled.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const AUTOSAVE_MS = 4000
const FILE = 'ed04-native-regression.txt'
const versions = {
  initial: 'ED04_INITIAL',
  control: 'ED04_AUTOSAVE_CONTROL',
  draft: 'ED04_UNSAVED_DRAFT',
  external: 'ED04_EXTERNAL_ONE',
  latest: 'ED04_EXTERNAL_TWO',
  kept: 'ED04_KEEP_DRAFT',
  keepExternal: 'ED04_EXTERNAL_THREE'
}

function requireFixture(root) {
  assert.match(root ?? '', /^\/(?:tmp|var\/tmp)\/ash(?:wl|x11)\.[A-Za-z0-9]{6}$/)
  const resolved = fs.realpathSync(root)
  assert.equal(
    path.dirname(resolved),
    fs.realpathSync(process.env.ASH_TEST_PRIVATE_ROOT ?? '/var/tmp')
  )
  assert.equal(path.basename(resolved), path.basename(root))
  for (const name of ['', 'project', 'profile']) {
    const dir = path.join(resolved, name)
    const info = fs.lstatSync(dir)
    assert.ok(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid())
    assert.equal(info.mode & 0o077, 0, 'fixture directory must be private')
  }
  const marker = fs.lstatSync(path.join(resolved, '.ash-desktop-lifecycle-fixture'))
  assert.ok(marker.isFile() && !marker.isSymbolicLink() && marker.uid === process.getuid())
  assert.equal(process.env.ASH_USER_DATA_PATH, path.join(root, 'profile'))
  return path.join(resolved, 'project', FILE)
}

function seed(root, defaultStateModule) {
  const file = requireFixture(root)
  assert.deepEqual(fs.readdirSync(path.join(root, 'profile')), [], 'profile must be fresh')
  assert.equal(fs.existsSync(file), false, 'fixture file must be new')
  const profileDir = path.join(root, 'profile', 'profiles', 'local-default')
  const legacy = path.join(profileDir, 'orca-data.json')
  assert.equal(fs.existsSync(path.join(profileDir, 'profile-state.db')), false)
  assert.equal(fs.existsSync(legacy), false)
  assert.equal(path.resolve(defaultStateModule), path.join(root, 'private-settings-defaults.cjs'))
  const { getDefaultPersistedState } = require(defaultStateModule)
  const state = getDefaultPersistedState(path.join(root, 'home'))
  state.settings.editorAutoSave = true
  state.settings.editorAutoSaveDelayMs = AUTOSAVE_MS
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(legacy, `${JSON.stringify(state)}\n`, { flag: 'wx', mode: 0o600 })
  fs.writeFileSync(file, versions.initial, { flag: 'wx', mode: 0o600 })
}

function readDisk(file) {
  const info = fs.lstatSync(file)
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1)
  assert.equal(info.uid, process.getuid())
  return fs.readFileSync(file, 'utf8')
}

function externalWrite(file, before, after) {
  // A real, independent filesystem write, not a renderer event or mocked IPC.
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW)
  try {
    const info = fs.fstatSync(fd)
    assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid())
    assert.equal(fs.readFileSync(fd, 'utf8'), before, 'disk changed before external writer ran')
    fs.ftruncateSync(fd, 0)
    const bytes = Buffer.from(after)
    assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, 0), bytes.length)
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(readDisk(file), after)
}

async function waitFor(check, description, timeout = 12_000) {
  const deadline = Date.now() + timeout
  do {
    if (await check()) {
      return
    }
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`Timed out: ${description}`)
}

// Sample continuously across two real autosave intervals. Failing early is
// essential: a later external write must not hide an earlier data-loss event.
async function assertProtected(file, diskVersion, assertDraft, duration = AUTOSAVE_MS * 2) {
  const deadline = Date.now() + duration
  do {
    assert.equal(readDisk(file), diskVersion, 'autosave overwrote external content without consent')
    await assertDraft()
    await delay(100)
  } while (Date.now() < deadline)
  assert.equal(readDisk(file), diskVersion, 'autosave overwrote external content without consent')
  await assertDraft()
}

// The public lifecycle runner registers this exact folder before invoking the editor
// fixture. A self-consistent activation response from another repo is not sufficient.
function requireRegisteredRepoId(registration, projectPath) {
  assert.equal(registration?.ok, true, 'disposable folder registration did not succeed')
  const repo = registration.result?.repo
  assert.equal(repo?.kind, 'folder', 'unexpected disposable repository kind')
  assert.equal(repo.path, projectPath, 'registered repository is not the disposable project')
  assert.ok(
    typeof repo.id === 'string' && repo.id.length > 0,
    'missing registered repository identity'
  )
  return repo.id
}

function requireActivatedWorktreeId(response, registeredRepoId) {
  assert.equal(response?.ok, true, 'could not activate the disposable workspace')
  const { activated, repoId, worktreeId } = response.result ?? {}
  assert.equal(activated, true, 'disposable workspace activation not confirmed')
  assert.ok(
    typeof repoId === 'string' && repoId.length > 0,
    'missing disposable repository identity'
  )
  assert.equal(repoId, registeredRepoId, 'activation did not resolve to the registered repository')
  assert.ok(
    typeof worktreeId === 'string' &&
      worktreeId.startsWith(`${repoId}::`) &&
      worktreeId.length > repoId.length + 2,
    'mismatched disposable worktree identity'
  )
  return worktreeId
}

async function selectDisposableWorktreeCard(page, worktreeId, timeout = 12_000) {
  assert.ok(
    typeof worktreeId === 'string' &&
      worktreeId.length > 0 &&
      Array.from(worktreeId).every((character) => character.codePointAt(0) >= 32),
    'missing or invalid disposable worktree identity'
  )
  const sidebarCards = page.locator(
    '[data-worktree-sidebar] [data-worktree-card-surface="true"]:visible'
  )
  const row = page.locator(
    `[data-worktree-sidebar] [role="option"][data-worktree-id=${JSON.stringify(worktreeId)}]`
  )
  const card = row.locator('[data-worktree-card-surface="true"]:visible')
  if (!(await sidebarCards.count())) {
    const sidebar = page.getByRole('button', { name: 'Toggle sidebar', exact: true })
    if (await sidebar.isVisible()) {
      await sidebar.click()
    }
  }
  const uniqueCard = async () => {
    const rows = await row.count()
    assert.ok(rows <= 1, 'ambiguous disposable worktree identity')
    if (rows === 0 || !(await row.isVisible())) {
      return false
    }
    const cards = await card.count()
    assert.ok(cards <= 1, 'ambiguous disposable worktree card')
    if (cards === 0) {
      return false
    }
    return card.evaluate(
      (element, id) =>
        element.closest('[data-worktree-id]')?.getAttribute('data-worktree-id') === id,
      worktreeId
    )
  }
  await waitFor(uniqueCard, 'missing disposable worktree card', timeout)
  // The row's aria-current distinguishes a genuinely active workspace from a
  // lineage parent whose card only looks active.
  if ((await row.getAttribute('aria-current')) !== 'page') {
    await card.click()
  }
  await waitFor(
    async () => {
      if (!(await uniqueCard())) {
        return false
      }
      return (
        (await row.getAttribute('aria-current')) === 'page' &&
        ['primary', 'secondary'].includes(await card.getAttribute('data-worktree-card-active'))
      )
    },
    'disposable worktree card did not become active',
    timeout
  )
}

async function run(root, clientModule) {
  const file = requireFixture(root)
  const expected = process.env.ASH_TEST_EXPECTED_NETNS
  const current = fs.readlinkSync('/proc/self/ns/net')
  const pid = Number(process.env.ASH_TEST_APP_PID)
  assert.match(expected ?? '', /^net:\[[0-9]+\]$/)
  assert.equal(process.env.ASH_TEST_PARENT_NETNS_FD, '9')
  assert.equal(fs.readlinkSync('/proc/self/fd/9'), expected)
  assert.notEqual(current, expected)
  assert.ok(Number.isInteger(pid) && pid > 1)
  assert.equal(fs.readlinkSync(`/proc/${pid}/ns/net`), current)
  assert.equal(process.env.ASH_TEST_APP_LOG_PATH, path.join(root, 'app.log'))

  const { RuntimeClient } = require(clientModule)
  const client = new RuntimeClient(process.env.ASH_USER_DATA_PATH)
  const projectPath = path.join(root, 'project')
  const registration = JSON.parse(readDisk(path.join(root, 'repo-add.json')))
  const registeredRepoId = requireRegisteredRepoId(registration, projectPath)
  const result = await client.call('worktree.activate', { worktree: projectPath })
  const worktreeId = requireActivatedWorktreeId(result, registeredRepoId)
  const { chromium } = require('playwright-core')
  let endpoint
  await waitFor(() => {
    endpoint = fs
      .readFileSync(path.join(root, 'app.log'), 'utf8')
      .match(
        /DevTools listening on (ws:\/\/127\.0\.0\.1:[0-9]+\/devtools\/browser\/[A-Za-z0-9_-]+)/
      )?.[1]
    return Boolean(endpoint)
  }, 'private DevTools endpoint')
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 10_000 })
  try {
    let page
    await waitFor(async () => {
      const candidates = []
      for (const context of browser.contexts()) {
        for (const target of context.pages()) {
          if (
            target.url().startsWith('file:') &&
            (await target.evaluate(() => Boolean(window.api?.settings)))
          ) {
            candidates.push(target)
          }
        }
      }
      assert.ok(candidates.length <= 1, 'ambiguous desktop renderer')
      page = candidates[0]
      return Boolean(page)
    }, 'packaged desktop renderer')
    page.setDefaultTimeout(10_000)
    const setting = await page.evaluate(async () => {
      const value = await window.api.settings.get()
      return { enabled: value.editorAutoSave, delay: value.editorAutoSaveDelayMs }
    })
    assert.deepEqual(setting, { enabled: true, delay: AUTOSAVE_MS })
    // Follow UI ownership: select the disposable worktree, then open its file
    // through the real Explorer rather than relying on a desktop hotkey or upstream CLI.
    const name = page.getByText(FILE, { exact: true })
    const row = page.locator('[data-file-explorer-row]:visible').filter({ has: name })
    let phase = 'select registered disposable project'
    try {
      const onboarding = page.getByRole('dialog', { name: 'Ash IDE onboarding', exact: true })
      if (await onboarding.isVisible()) {
        phase = 'skip onboarding in disposable profile'
        await page.keyboard.press('Escape')
        const confirm = page.getByRole('button', { name: 'Skip', exact: true })
        await confirm.click()
        await onboarding.waitFor({ state: 'hidden' })
        phase = 'select registered disposable project'
      }
      await selectDisposableWorktreeCard(page, worktreeId)
      phase = 'open file explorer'
      if (!(await row.isVisible())) {
        const explorer = page.getByRole('button', { name: /^Explorer(?:$| \()/ })
        if (!(await explorer.isVisible())) {
          const sidebar = page.getByRole('button', { name: 'Toggle right sidebar', exact: true })
          await sidebar.click()
        }
        if (!(await row.isVisible())) {
          await explorer.click()
        }
      }
      phase = 'open disposable file in Explorer'
      await row.waitFor({ state: 'visible' })
      await row.dblclick()
    } catch (error) {
      const summary = await page.evaluate(() => ({
        cards: Array.from(document.querySelectorAll('[data-worktree-card-surface]')).map((el) => ({
          text: el.innerText.slice(0, 120),
          active: el.hasAttribute('data-worktree-card-active')
        })),
        labels: Array.from(document.querySelectorAll('button[aria-label]'))
          .slice(0, 24)
          .map((el) => el.getAttribute('aria-label')),
        explorerRows: document.querySelectorAll('[data-file-explorer-row]').length
      }))
      throw new Error(`${phase}: ${error.message}; isolated UI: ${JSON.stringify(summary)}`)
    }
    const editor = page.locator('.monaco-editor:visible')
    const lines = (scope) => scope.locator('.view-lines .view-line')
    const expectText = async (scope, text) => {
      assert.deepEqual(await lines(scope).allTextContents(), [text], 'Monaco buffer differs')
    }
    const waitText = async (scope, text) => {
      let observed = []
      try {
        await waitFor(async () => {
          observed = await lines(scope).allTextContents()
          return observed.length === 1 && observed[0] === text
        }, `Monaco displays ${text}`)
      } catch (error) {
        const detail = await page.evaluate(() =>
          [...document.querySelectorAll('[role=dialog]')].map((el) => ({
            text: el.innerText.slice(0, 420),
            editors: [...el.querySelectorAll('.monaco-editor')].map((e) => ({
              class: e.className,
              lines: [...e.querySelectorAll('.view-line')]
                .map((line) => line.textContent)
                .slice(0, 8)
            }))
          }))
        )
        throw new Error(
          `${error.message}; rendered=${JSON.stringify(observed)}; disk=${JSON.stringify(readDisk(file))}; dialogs=${JSON.stringify(detail)}`
        )
      }
    }
    const edit = async (text) => {
      await lines(editor).click()
      await page.keyboard.press('Control+a')
      await page.keyboard.insertText(text)
    }
    const banner = page.getByRole('alert').filter({
      hasText: 'This file changed on disk while you have unsaved edits.'
    })
    const compare = page.getByRole('dialog', { name: 'File changed on disk' })
    const openCompare = async (disk, draft) => {
      await banner.getByRole('button', { name: 'Compare', exact: true }).click()
      await compare.waitFor({ state: 'visible' })
      const left = compare.locator('.editor.original .monaco-editor')
      const right = compare.locator('.editor.modified .monaco-editor')
      await waitText(left, disk)
      await waitText(right, draft)
      await assertProtected(file, disk, async () => {
        await expectText(left, disk)
        await expectText(right, draft)
      })
    }

    // Positive control: failure to autosave a normal edit cannot masquerade
    // as successful conflict protection.
    await waitText(editor, versions.initial)
    assert.equal(readDisk(file), versions.initial)
    await edit(versions.control)
    await waitFor(() => readDisk(file) === versions.control, 'ordinary autosave writes disk')
    await expectText(editor, versions.control)
    console.error('ED04 CHECKPOINT: ORDINARY AUTOSAVE PASSED')

    await edit(versions.draft)
    externalWrite(file, versions.control, versions.external)
    await banner.waitFor({ state: 'visible' })
    await assertProtected(file, versions.external, () => expectText(editor, versions.draft))
    externalWrite(file, versions.external, versions.latest)
    await openCompare(versions.latest, versions.draft)
    console.error('ED04 CHECKPOINT: FIRST COMPARE PASSED')
    await page.keyboard.press('Escape')
    await compare.waitFor({ state: 'hidden' })
    await banner.waitFor({ state: 'visible' })
    await assertProtected(file, versions.latest, () => expectText(editor, versions.draft))
    await banner.getByRole('button', { name: 'Reload from Disk', exact: true }).click()
    await banner.waitFor({ state: 'hidden' })
    await waitText(editor, versions.latest)
    await assertProtected(file, versions.latest, () => expectText(editor, versions.latest))
    console.error('ED04 CHECKPOINT: RELOAD PASSED')

    await edit(versions.kept)
    await waitText(editor, versions.kept)
    externalWrite(file, versions.latest, versions.keepExternal)
    await banner.waitFor({ state: 'visible' })
    await openCompare(versions.keepExternal, versions.kept)
    console.error('ED04 CHECKPOINT: SECOND COMPARE PASSED')
    await compare.getByRole('button', { name: 'Keep My Edits', exact: true }).click()
    await compare.waitFor({ state: 'hidden' })
    await banner.waitFor({ state: 'hidden' })
    await waitText(editor, versions.kept)
    await waitFor(
      () => readDisk(file) === versions.kept,
      'guarded autosave after explicit Keep consent'
    )
    await assertProtected(file, versions.kept, () => expectText(editor, versions.kept))
    console.log(
      JSON.stringify({
        ok: true,
        acceptance: ['ED-04', 'WG-08'],
        appPid: pid,
        autosaveDelayMs: AUTOSAVE_MS,
        protectionWindowMs: AUTOSAVE_MS * 2,
        autosaveControl: true,
        compare: true,
        reload: true,
        keep: true,
        draftPreservedUntilChoice: true
      })
    )
  } finally {
    await browser.close()
  }
}

if (require.main === module) {
  const [mode, root, modulePath] = process.argv.slice(2)
  if (mode === 'seed') {
    seed(root, modulePath)
  } else if (mode === 'run') {
    run(root, modulePath).catch((error) => {
      console.error(error.message)
      process.exitCode = 1
    })
  } else {
    throw new Error('Expected seed or run')
  }
}

module.exports = {
  requireFixture,
  externalWrite,
  assertProtected,
  seed,
  versions,
  requireRegisteredRepoId,
  requireActivatedWorktreeId,
  selectDisposableWorktreeCard
}
