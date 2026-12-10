const { execFileSync } = require('node:child_process')
const { realpathSync } = require('node:fs')

// This is a checkout claim, not a signature or proof of what entered the bundle.
function packagedSourceCommit(
  appDir,
  projectDir,
  configured = process.env.ASH_BUILD_COMMIT || process.env.GITHUB_SHA
) {
  try {
    // Main files come from appDir; extraResources come from projectDir.
    const cwd = realpathSync(appDir)
    if (realpathSync(projectDir) !== cwd) {
      return null
    }
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    // Git commands run from hooks and tooling may inherit another checkout or index.
    // In that case omit the optional claim instead of describing an ambiguous source.
    const overrides = git('rev-parse', '--local-env-vars').trimEnd().split('\n')
    if (overrides.some((name) => Object.hasOwn(process.env, name))) {
      return null
    }
    // A source archive nested in another checkout must not inherit its parent's HEAD.
    if (realpathSync(git('rev-parse', '--show-toplevel').trimEnd()) !== cwd) {
      return null
    }
    const head = git('rev-parse', '--verify', 'HEAD^{commit}').trimEnd()
    if (!/^[a-f0-9]{40}$/.test(head) || (configured && configured !== head)) {
      return null
    }
    // A developer's status display preferences must not hide uncommitted inputs.
    return git(
      'status',
      '--porcelain=v1',
      '--untracked-files=normal',
      '--ignore-submodules=none'
    ) === ''
      ? head
      : null
  } catch {
    return null
  }
}

module.exports = { packagedSourceCommit }
