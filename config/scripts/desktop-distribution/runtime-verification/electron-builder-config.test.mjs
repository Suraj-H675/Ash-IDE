import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = join(import.meta.dirname, '../../..', '..')

const require = createRequire(import.meta.url)
const electronBuilderConfig = require('../../../electron-builder.config.cjs')
const {
  EXCLUDED_ASH_MOBILE_RELAY_MODULES,
  EXCLUDED_ASH_MOBILE_SERVICE_ROOTS
} = require('../../../excluded-ash-mobile-relay-artifacts.cjs')
const { copyFiles, FileMatcher } = require('app-builder-lib/out/fileMatcher')
const { createPackage, listPackage } = require('@electron/asar')

describe('electron-builder config', () => {
  it('removes unused mobile/relay protocol files but retains local messaging and browser functionality', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ash-excluded-mobile-relay-files-'))
    const source = join(root, 'app')
    const destination = join(root, 'selected')
    const excluded = [
      ...EXCLUDED_ASH_MOBILE_RELAY_MODULES,
      ...EXCLUDED_ASH_MOBILE_SERVICE_ROOTS.map((path) => `${path}/index.js`)
    ]
    const retained = [
      'package.json',
      'out/main/daemon-entry.js',
      'out/main/browser-extension-native-host-supervisor-entry.js',
      'out/cli/runtime/client.js',
      'out/shared/mobile-markdown-document.js',
      'out/shared/mobile-bridge-frame-bytes.js',
      'out/shared/remote-runtime/remote-runtime-client-error.js'
    ]
    try {
      for (const relativePath of [...excluded, ...retained]) {
        const file = join(source, relativePath)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, 'synthetic package fixture, not a user file\n')
      }
      const matcher = new FileMatcher(
        source,
        destination,
        (value) => value,
        electronBuilderConfig.files
      )
      await copyFiles([matcher])
      for (const relativePath of excluded) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(false)
      }
      for (const relativePath of retained) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(true)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it('does not package unregistered Jira or Linear CLI command modules while keeping local commands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ash-excluded-tracker-cli-'))
    const source = join(root, 'app')
    const destination = join(root, 'selected')
    const excluded = [
      'out/cli/handlers/jira.js',
      'out/cli/handlers/jira-write.js',
      'out/cli/handlers/linear.js',
      'out/cli/handlers/linear-comment-write.js',
      'out/cli/handlers/linear-list-issues.js',
      'out/cli/handlers/linear-relation-write.js',
      'out/cli/handlers/linear-save-issue.js',
      'out/cli/jira-format.js',
      'out/cli/jira-handler-group.js',
      'out/cli/linear-format.js',
      'out/cli/linear-handler-group.js',
      'out/cli/linear-request-builders.js',
      'out/cli/linear-save-issue-request.js',
      'out/cli/specs/jira.js',
      'out/cli/specs/linear.js',
      'out/cli/specs/linear-mcp.js'
    ]
    const retained = [
      'package.json',
      'out/cli/index.js',
      'out/cli/handlers/terminal.js',
      'out/cli/handlers/worktree-linear-issue-link.js',
      'out/cli/jira-target.js',
      'out/cli/reference-input.js',
      'out/shared/jira/jira-issue-url.js'
    ]
    try {
      for (const relativePath of [...excluded, ...retained]) {
        const file = join(source, relativePath)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, 'synthetic dependency marker\n')
      }
      const matcher = new FileMatcher(
        source,
        destination,
        (value) => value,
        electronBuilderConfig.files
      )
      await copyFiles([matcher])
      for (const relativePath of excluded) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(false)
      }
      for (const relativePath of retained) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(true)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('removes general app-plugin host and marketplace files without removing browser extensions or local runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ash-excluded-application-plugins-'))
    const source = join(root, 'app')
    const destination = join(root, 'selected')
    const excluded = [
      'out/main/plugin-host-entry.js',
      'out/main/plugins/plugin-authoring-checks.js',
      'resources/plugins/launch/bundled-plugins.json',
      'resources/plugins/launch/orca-marketplace.json',
      'resources/plugins/declarative/orca-runtime.mjs',
      'resources/plugins/types/orca-host.d.ts'
    ]
    const retained = [
      'out/main/daemon-entry.js',
      'out/main/browser-extension-native-host-supervisor-entry.js',
      'out/main/agent-hooks/ash-hook.js',
      'out/renderer/assets/onboarding-theme-gallery.js'
    ]
    try {
      for (const relativePath of [...excluded, ...retained]) {
        const file = join(source, relativePath)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, 'synthetic packaging path, not real user data\n')
      }
      const matcher = new FileMatcher(
        source,
        destination,
        (value) => value,
        electronBuilderConfig.files
      )
      await copyFiles([matcher])
      for (const relativePath of excluded) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(false)
      }
      for (const relativePath of retained) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(true)
      }
      for (const platform of ['linux', 'mac', 'win']) {
        const resources = electronBuilderConfig[platform].extraResources
        expect(
          resources.some(
            ({ from, to }) =>
              from.startsWith('resources/plugins') || to === 'plugins' || to.startsWith('plugins/')
          )
        ).toBe(false)
        expect(resources.some(({ to }) => to === 'native-chat-visuals')).toBe(true)
      }
      expect(electronBuilderConfig.asarUnpack).toContain(
        'out/main/browser-extension-native-host-supervisor-entry.js'
      )
      expect(electronBuilderConfig.asarUnpack).not.toContain('out/main/plugin-host-entry.js')
      expect(electronBuilderConfig.asarUnpack).not.toContain(
        'out/main/plugins/plugin-authoring-checks.js'
      )
      expect(electronBuilderConfig.asarUnpack).not.toContain('resources/plugins/declarative/*.mjs')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps Linux Wayland app_id, desktop entry and window association on Ash identity', async () => {
    const manifest = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'))
    const desktopName = manifest.desktopName
    expect(electronBuilderConfig.appId).toBe('com.ashide.desktop')
    expect(desktopName).toBe(`${electronBuilderConfig.appId}.desktop`)
    expect(electronBuilderConfig.linux.syncDesktopName).toBe(true)
    expect(electronBuilderConfig.linux.desktop.entry.StartupWMClass).toBe(
      electronBuilderConfig.appId
    )
    expect(electronBuilderConfig.linux.executableName).toBe('ash-ide')
  })
  it('never selects gitignored private profile/cache/audit or prior package output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ash-package-private-inputs-'))
    const source = join(root, 'app')
    const destination = join(root, 'selected')
    const included = ['package.json', 'out/main/index.js', 'out/renderer/index.html']
    const forbidden = [
      '.cache/ash-profile/ash-runtime.json',
      '.cache/appimage-test-home/.config/provider-token.json',
      '.audit/qa-private-fixture.json',
      '.private/synthetic-marker.txt',
      '.tmp/profile-state-recovery.json',
      'dist/ash-ide-linux.AppImage',
      'release/archive.tar.gz'
    ]
    try {
      for (const relativePath of [...included, ...forbidden]) {
        const file = join(source, relativePath)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, 'disposable test fixture, no real credentials\n')
      }
      const matcher = new FileMatcher(
        source,
        destination,
        (value) => value,
        electronBuilderConfig.files
      )
      await copyFiles([matcher])
      for (const relativePath of included) {
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(true)
      }
      for (const relativePath of forbidden) {
        expect(
          matcher.createFilter()(
            join(source, relativePath),
            await lstat(join(source, relativePath))
          ),
          relativePath
        ).toBe(false)
        expect(existsSync(join(destination, relativePath)), relativePath).toBe(false)
      }
      const archive = join(root, 'selected.asar')
      await createPackage(destination, archive)
      const entries = listPackage(archive).map((entry) => entry.replace(/\\/g, '/'))
      expect(entries.some((entry) => entry.endsWith('/out/main/index.js'))).toBe(true)
      expect(entries.some((entry) => entry.split('/').includes('.private'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it('ignores the synthetic private marker through Git and excludes it from Windows extra resources', async () => {
    const marker = '.private/synthetic-marker.txt'
    const { stdout } = await promisify(execFile)(
      'git',
      ['check-ignore', '--verbose', '--no-index', '--', marker],
      { cwd: REPO_ROOT }
    )
    expect(stdout).toMatch(/\.gitignore:\d+:\/\.private\/\s+\.private\/synthetic-marker\.txt/)

    const root = await mkdtemp(join(tmpdir(), 'ash-private-extra-resources-'))
    const source = join(root, 'source')
    const resources = join(root, 'resources')
    try {
      const entries = electronBuilderConfig.win.extraResources
      for (const { from, to } of entries) {
        expect(from).not.toMatch(/(^|[\\/])\.private([\\/]|$)/i)
        expect(to).not.toMatch(/(^|[\\/])\.private([\\/]|$)/i)
        expect(from).not.toMatch(/^\.?[\\/]?$/)
      }
      const launcher = entries.find(({ to }) => to === 'bin/ash-ide.cmd')
      expect(launcher).toBeDefined()
      for (const relativePath of [marker, launcher.from]) {
        const file = join(source, relativePath)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, 'synthetic marker, no private data\n')
      }
      await copyFiles([
        new FileMatcher(join(source, launcher.from), join(resources, launcher.to), (value) => value)
      ])
      expect(existsSync(join(resources, launcher.to))).toBe(true)
      expect(existsSync(join(resources, '.private'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each(['file', 'directory'])('keeps a root notes %s out of app.asar', async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'orca-packaging-notes-'))
    const source = join(root, 'app')
    const destination = join(root, 'selected')
    const runtimePaths = [
      'package.json',
      'out/main/index.js',
      'out/renderer/index.html',
      'out/cli/index.js',
      'out/shared/index.js',
      'out/main/notes/index.js',
      'out/renderer/assets/notes/help.md',
      'resources/notes/help.md',
      'notes.txt'
    ]
    const notesPaths =
      kind === 'file'
        ? ['notes']
        : [
            'notes/build.log',
            'notes/installed-orca-backup/Orca.exe',
            'notes/installed-orca-backup/resources/app.asar',
            'notes/orca-windows-setup.exe',
            'notes/.recovery/state.json'
          ]
    try {
      for (const fixturePath of [...runtimePaths, ...notesPaths]) {
        const file = join(source, fixturePath)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, 'synthetic fixture\n')
      }
      if (kind === 'directory') {
        await mkdir(join(source, 'notes', 'empty'))
      }
      const matcher = new FileMatcher(
        source,
        destination,
        (value) => value,
        electronBuilderConfig.files
      )
      // copyFiles adds the default include and prunes excluded directories during traversal.
      await copyFiles([matcher])
      for (const runtimePath of runtimePaths) {
        expect(await readFile(join(destination, runtimePath), 'utf8')).toBe('synthetic fixture\n')
      }
      const isPacked = matcher.createFilter()
      for (const notesPath of new Set(['notes', ...notesPaths])) {
        const file = join(source, notesPath)
        expect(isPacked(file, await lstat(file)), notesPath).toBe(false)
      }
      expect(existsSync(join(destination, 'notes'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // All-negation lists implicitly include **/*; missing examples exclusion shipped hostile-panel in 1.4.160-rc.3. Exercise real matcher, not pattern spelling.

  // CI never creates ~270MB/branch out/electron-dev caches; only local packages exposed this bloat.

  // Ash excludes the remote SSH relay; no relay resource should be shipped.

  // Bundled agent-browser answered "No skills found" because only its binary shipped (#17705).
  const hostBuilderPlatform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform]
  it.runIf(hostBuilderPlatform)(
    'ships the agent-browser skill catalog the packaged binary resolves',
    async () => {
      const resourcesDir = await mkdtemp(join(tmpdir(), 'orca-packaged-agent-browser-'))
      try {
        const resources = electronBuilderConfig[hostBuilderPlatform].extraResources.filter(
          (entry) => entry.from.startsWith('node_modules/agent-browser/') || entry.to === 'skills'
        )
        const expand = (value) => value.replace('${arch}', process.arch)
        await copyFiles(
          resources.map(
            (entry) =>
              new FileMatcher(
                join(REPO_ROOT, expand(entry.from)),
                join(resourcesDir, expand(entry.to)),
                (value) => value
              )
          )
        )
        const binary = resources.find((entry) => entry.to.startsWith('agent-browser-'))
        expect(binary).toBeDefined()
        const binaryPath = join(resourcesDir, expand(binary.to))
        // afterPack restores the executable bit; upstream tarball modes vary.
        await chmod(binaryPath, 0o755)
        const { AGENT_BROWSER_SKILLS_DIR: _override, ...env } = process.env
        const { stdout } = await promisify(execFile)(binaryPath, ['skills', 'get', 'core'], {
          env,
          windowsHide: true
        })
        expect(stdout).toContain('name: core')
      } finally {
        await rm(resourcesDir, { recursive: true, force: true })
      }
    }
  )

  it('packages only the local desktop surface, not retired mobile, SSH or voice resources', () => {
    const targets = ['linux', 'mac', 'win']
    for (const platform of targets) {
      const resources = electronBuilderConfig[platform].extraResources
      expect(resources).toEqual(expect.arrayContaining([expect.objectContaining({ to: 'skills' })]))
      for (const resource of resources) {
        expect(resource.from).not.toMatch(/out\/relay|out\/orcad-template|sherpa-onnx/)
        expect(resource.to).not.toMatch(/^relay$|^orcad-template|sherpa-onnx/)
      }
    }
    expect(electronBuilderConfig.files).toContain('!out/mobile-web{,/**/*}')
    expect(electronBuilderConfig.asarUnpack).not.toContain('out/mobile-web/**')
    const beforePack = electronBuilderConfig.beforePack.toString()
    expect(beforePack).toContain('assertNotDarkBuild')
    expect(beforePack).not.toMatch(/assertMobileWebBundleBuilt|assertOrcadTemplateBuilt/)
    const afterPack = electronBuilderConfig.afterPack.toString()
    expect(afterPack).not.toMatch(/assertPackagedWebClient|assertPackagedServeSelectionEntry/)
    expect(afterPack).toContain('createAshPackageInputIdentityClaim')
    expect(afterPack.indexOf('normalizeLinuxPackagedFilePermissions')).toBeLessThan(
      afterPack.indexOf('createAshPackageInputIdentityClaim')
    )
    expect(afterPack).toContain('verifyPackagedMainRuntimeDeps')
    expect(afterPack).toContain('verifyPackagedDaemonEntryBoots')
  })

  it('runs native desktop and package builds without excluded payloads or altering installed CLI', async () => {
    const { scripts } = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'))
    for (const name of [
      'build:desktop:assets',
      'build:release',
      'build:release:javascript',
      'build:release:javascript:parallel',
      'build:release:host',
      'build:release:parallel'
    ]) {
      expect(scripts[name], name).not.toMatch(/build:(?:mobile-web|wsl-guest|web-from-renderer)/)
    }
    expect(scripts['build:desktop:assets']).toContain('build:cli:assets')
    expect(scripts['build:desktop:assets']).toContain('verify:built-skills-cli')
    expect(scripts['verify:built-skills-cli']).toContain('verify-compiled-profile-recovery.cjs')
    expect(scripts['build:cli:assets']).not.toContain('prepare:cli-output')
    expect(scripts['build:linux']).toContain('build:native')
    expect(scripts['build:linux']).toContain('ensure:electron-runtime')
  })

  it('validates each AppImage before electron-builder publishes it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ash-electron-builder-appimage-'))
    try {
      const appImage = join(root, 'ash-ide-linux.AppImage')
      await writeFile(appImage, 'not an ELF')
      await chmod(appImage, 0o755)

      expect(() =>
        electronBuilderConfig.artifactBuildCompleted({ file: appImage, arch: 1 })
      ).toThrow(/ELF header is outside/)
      expect(() =>
        electronBuilderConfig.artifactBuildCompleted({ file: appImage, arch: 3 })
      ).toThrow(/filename targets x64, but electron-builder target is arm64/)
      const arm64AppImage = join(root, 'ash-ide-linux-arm64.AppImage')
      await writeFile(arm64AppImage, 'not an ELF')
      await chmod(arm64AppImage, 0o755)
      expect(() =>
        electronBuilderConfig.artifactBuildCompleted({ file: arm64AppImage, arch: 3 })
      ).toThrow(/ELF header is outside/)
      const oldOrca = join(root, 'orca-linux.AppImage')
      await writeFile(oldOrca, 'not an ELF')
      expect(() =>
        electronBuilderConfig.artifactBuildCompleted({ file: oldOrca, arch: 1 })
      ).toThrow(/unsupported artifact name/)
      expect(() =>
        electronBuilderConfig.artifactBuildCompleted({ file: join(root, 'ash-ide.deb') })
      ).not.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('arch-aware packaging guard', () => {
  // electron-builder Arch enum: ia32=0, x64=1, armv7l=2, arm64=3.
  const HOST_ARCH = process.arch === 'arm64' ? 3 : 1

  const packHost = (arch) =>
    electronBuilderConfig.beforePack(
      { electronPlatformName: process.platform, arch },
      () => undefined
    )

  it('refuses to package a dark layout-owner build', () => {
    const previous = process.env.ORCA_LAYOUT_OWNER
    process.env.ORCA_LAYOUT_OWNER = 'main'
    try {
      expect(() => packHost(HOST_ARCH)).toThrow('ORCA_LAYOUT_OWNER=main')
    } finally {
      if (previous === undefined) {
        delete process.env.ORCA_LAYOUT_OWNER
      } else {
        process.env.ORCA_LAYOUT_OWNER = previous
      }
    }
  })

  // The host's own build is the foreign-arch case: a Windows checkout compiles these for its CPU only.
})

it('packages Ash identities with no automatic publisher, signing relay or uninstall data deletion', () => {
  expect(electronBuilderConfig.appId).toBe('com.ashide.desktop')
  expect(electronBuilderConfig.publish).toBeNull()
  expect(electronBuilderConfig.mac).toMatchObject({ identity: null, notarize: false })
  expect(electronBuilderConfig.win).not.toHaveProperty('signtoolOptions')
  expect(electronBuilderConfig.nsis).toMatchObject({ deleteAppDataOnUninstall: false })
  const { assertAshLocalPackaging } = require('../ash-local-packaging.cjs')
  expect(() => assertAshLocalPackaging({}, 'darwin')).not.toThrow()
  expect(() => assertAshLocalPackaging({ ORCA_MAC_RELEASE: '1' })).toThrow(/approved signing/)
  expect(() =>
    assertAshLocalPackaging({ ORCA_WIN_UNINSTALLER_SIGNED_PATH: 'foreign.exe' })
  ).toThrow(/approved signing/)
  expect(() => assertAshLocalPackaging({ WIN_CSC_LINK: 'foreign.pfx' }, 'win32')).toThrow(
    /without release signing inputs/
  )
})

it('excludes private native workbench builds even inside the reviewed output tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ash-private-workbench-output-'))
  const source = join(root, 'app')
  const destination = join(root, 'selected')
  const runtime = [
    'package.json',
    'out/main/index.js',
    'out/preload/index.js',
    'out/renderer/index.html',
    'out/cli/index.js',
    'out/shared/index.js'
  ]
  const fixtures = [
    'out/m3-native.fixture/build/main/index.js',
    'out/m3-restoration-host/build/preload/index.js',
    'out/m3-view-stress-runner.fixture/build/renderer/index.html'
  ]
  try {
    for (const path of [...runtime, ...fixtures]) {
      const file = join(source, path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, 'synthetic fixture\n')
    }
    const matcher = new FileMatcher(
      source,
      destination,
      (value) => value,
      electronBuilderConfig.files
    )
    await copyFiles([matcher])
    for (const path of runtime) {
      expect(await readFile(join(destination, path), 'utf8')).toBe('synthetic fixture\n')
    }
    for (const path of fixtures) {
      expect(existsSync(join(destination, path)), path).toBe(false)
      expect(existsSync(join(destination, ...path.split('/').slice(0, 2))), path).toBe(false)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
