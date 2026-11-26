/**
 * Canary tests for scripts/check-install.mjs.
 *
 * The canary runs the real check against a THROWAWAY profile directory so the
 * assertions never depend on how this machine happens to be installed. Three
 * shapes are exercised, matching the three ways a profile link goes stale:
 *
 *   1. dangling link   — the junction/link target directory no longer exists
 *                        (what renaming the project directory produces: dsh
 *                        aborts with 'cannot resolve profile bundle')
 *   2. healthy link    — the target exists and is byte-identical to the source
 *   3. stale link spec — the 'link:' specifier and the lockfile still name the
 *                        OLD absolute path even though the link itself resolves
 *
 * Run from anywhere:  node scripts/check-install.test.mjs
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const source = resolve(here, '..')
const PLUGIN = 'dsh-subagent-model-scope'

/** Create a disposable profile whose node_modules/<plugin> is the given kind of link. */
function makeProfile(kind, options = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
  mkdirSync(join(profile, 'node_modules'), { recursive: true })
  const link = join(profile, 'node_modules', PLUGIN)
  if (kind === 'dangling') {
    symlinkSync(options.target, link, 'junction')
  } else if (kind === 'healthy') {
    symlinkSync(source, link, 'junction')
  }
  // A healthy canary profile points its dependency at the real package directory,
  // which is exactly what the check demands of this machine's profile.
  const specifier = options.specifier ?? `link:${source}`
  const bundles = options.bundles ?? [PLUGIN]
  const dependencies = options.dependencies ?? { [PLUGIN]: specifier }
  writeFileSync(
    join(profile, 'package.json'),
    `${JSON.stringify({ name: 'dsh-profile-canary', private: true, dependencies, dsh: { profile: { bundles } } }, undefined, 2)}\n`,
    'utf8',
  )
  return profile
}

/** Run check-install against one synthetic profile and return its exit code and output. */
function runCheck(profile) {
  const reportPath = join(profile, 'check-install.result.txt')
  const result = spawnSync(process.execPath, [join(source, 'scripts', 'check-install.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, DSH_PROFILE_DIR: profile, DSH_CHECK_RESULT: reportPath },
  })
  let report
  try {
    report = readFileSync(reportPath, 'utf8')
  } catch {
    report = ''
  }
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`, report }
}

const failures = []
let total = 0
function test(name, fn) {
  total += 1
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`not ok - ${name}`)
    console.log(`  ${String(error).split('\n').slice(0, 6).join('\n  ')}`)
  }
}

const profiles = []
try {
  test(':: a dangling link fails the check and names the missing target', () => {
    const missing = join(tmpdir(), `dsh-missing-${process.pid}-${Date.now()}`, PLUGIN)
    const profile = makeProfile('dangling', { target: missing, specifier: `link:${missing}` })
    profiles.push(profile)
    const { status, output } = runCheck(profile)
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`)
    assert.match(output, /cannot resolve bundle/, output)
    assert.match(output, /missing directory|dangling link/, output)
  })

  test(':: a healthy link passes the check', () => {
    const profile = makeProfile('healthy')
    profiles.push(profile)
    const { status, output } = runCheck(profile)
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`)
    assert.match(output, /OK: the profile can resolve and load this plugin/, output)
  })

  test(':: a link specifier that still names the old path fails even when the link resolves', () => {
    const missing = join(tmpdir(), `dsh-old-${process.pid}-${Date.now()}`, PLUGIN)
    const profile = makeProfile('healthy', { specifier: `link:${missing}` })
    profiles.push(profile)
    const { status, output } = runCheck(profile)
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`)
    assert.match(output, /still points at a missing directory/, output)
  })

  test(':: a resolvable package that is missing from dsh.profile.bundles fails', () => {
    const profile = makeProfile('healthy', { bundles: [] })
    profiles.push(profile)
    const { status, output } = runCheck(profile)
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`)
    assert.match(output, /absent from dsh\.profile\.bundles/, output)
  })

  test(':: the check writes a verdict into its result file', () => {
    const profile = makeProfile('healthy')
    profiles.push(profile)
    const { report } = runCheck(profile)
    assert.match(report, /^OK: the profile can resolve and load this plugin$/m, report)
  })
} finally {
  for (const profile of profiles) rmSync(profile, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.log(`\n${failures.length} assertion(s) failed`)
  process.exit(1)
}
console.log(`\n${total} assertions passed`)
