/**
 * Prove that the desktop profile can still resolve this plugin as a bundle.
 *
 * Profile loading (dsh-app-boot `resolveBundleDir()`) locates a bundle purely by
 * running `createRequire(profile/package.json).resolve.paths(name)` and checking
 * for `<searchPath>/<name>/package.json`. It never reads `dependencies`, so a
 * dangling link / junction under the profile's node_modules is invisible to the
 * manifest and only shows up as a startup abort:
 *
 *   dsh: cannot resolve profile bundle "dsh-subagent-model-scope" ...
 *
 * That is exactly what happens after the project directory is renamed: every
 * pointer that stores the OLD absolute path (the junction target, the `link:`
 * dependency specifier, the pnpm lockfile entries) keeps aiming at a directory
 * that no longer exists.
 *
 * This script reproduces dsh's own search order, asserts the plugin resolves,
 * compares the resolved copy against the workspace copy, and fails on any
 * stale pointer that still names a non-existent target.
 *
 * Run from anywhere:  node scripts/check-install.mjs
 * Exit code 0 = healthy, 1 = broken (details land in check-install.result.txt).
 * test/check-install.test.mjs drives it through DSH_PROFILE_DIR with a
 * throwaway profile (and DSH_CHECK_RESULT to redirect the report), so the
 * canary never inspects this machine's profile.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = resolve(here, '..')
const PLUGIN = 'dsh-subagent-model-scope'
const PROFILE = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')
const INSTALL_ANCHOR =
  process.env.DSH_INSTALL_ANCHOR ?? join(dirname(process.execPath), '..', '..', '..', 'app.asar', 'dsh', 'package.json')
const RESULT_FILE = process.env.DSH_CHECK_RESULT ?? join(source, 'check-install.result.txt')
const FILES = ['index.js', 'client.js', 'takeover.js', 'inline-helpers.js', 'scope-policy.js', 'archive-sweep.js', 'package.json', 'cordis.patch.yml']

const out = []
const failures = []
const fail = (line) => {
  failures.push(line)
  out.push(`FAIL ${line}`)
}

/**
 * Absolute paths named by a `link:` specifier in a manifest or lockfile.
 *
 * A Windows path shows up as `link:D:\...` (also caught by the drive-letter
 * scan below), but POSIX ones are `link:/home/...` and would otherwise be
 * invisible — the stale-pointer check has to work on both.
 * @param {string} text
 * @returns {Set<string>}
 */
function linkTargets(text) {
  const found = new Set()
  for (const raw of text.split(/\r?\n/)) {
    for (const match of raw.matchAll(/link:([^"',\s]+)/g)) {
      const value = match[1].replaceAll('\\\\', '/').replaceAll('\\', '/').replace(/\/+$/, '')
      if (value.length < 4) continue
      found.add(isAbsolute(value) ? value : join(PROFILE, value))
    }
  }
  return found
}

/** dsh-app-boot's packageDirFromAnchor(), verbatim in behaviour. */
function packageDirFromAnchor(anchor, packageName) {
  for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/** dsh-app-boot's resolveBundleDir(): installation anchor first, then the profile. */
function resolveBundleDir(packageName) {
  for (const anchor of [INSTALL_ANCHOR, join(PROFILE, 'package.json')]) {
    const dir = packageDirFromAnchor(anchor, packageName)
    if (dir !== undefined) return dir
  }
  return undefined
}

out.push(`package root: ${source} (exists=${existsSync(source)})`)
if (!existsSync(source)) fail(`the plugin package directory is missing: ${source}`)

// 1. The exact resolution the Host performs at startup.
const resolved = resolveBundleDir(PLUGIN)
out.push(`RESOLVED ${resolved ?? '(none)'}`)
if (resolved === undefined) {
  fail(
    `the profile cannot resolve bundle "${PLUGIN}"; dsh aborts with: ` +
      `dsh: cannot resolve profile bundle "${PLUGIN}" from the dsh installation or ${PROFILE}`,
  )
} else {
  // 2. The resolved directory must be a complete copy of this package.
  //    A published install resolves to the profile's own copy, so the two paths
  //    normally differ; a `link:` install resolves straight back to this directory.
  const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
  let samePath = false
  try {
    samePath = realpathSync.native(source).toLowerCase() === realpathSync.native(resolved).toLowerCase()
  } catch (error) {
    fail(`cannot realpath the resolved copy: ${String(error)}`)
  }
  out.push(`resolved ${samePath ? 'is' : 'is not'} this directory: ${samePath}`)
  for (const file of FILES) {
    const a = join(source, file)
    const b = join(resolved, file)
    if (!existsSync(a) || !existsSync(b)) {
      fail(`${file}: MISSING source=${existsSync(a)} installed=${existsSync(b)}`)
      continue
    }
    const match = sha256(a) === sha256(b)
    out.push(`  ${file}: match=${match}`)
    if (!match) fail(`${file}: the copy the profile loads differs from this package`)
  }
}

// 3. Every pointer at this package must name the current project root, and no
//    pointer at all may name a directory that no longer exists.
//    (junction target / 'link:' dependency specifier / pnpm lockfile entries)
const expected = source.replaceAll('\\', '/').toLowerCase()
const pointerFiles = [
  { path: join(PROFILE, 'package.json'), kind: 'profile manifest' },
  { path: join(PROFILE, 'pnpm-lock.yaml'), kind: 'pnpm lockfile' },
]
for (const { path, kind } of pointerFiles) {
  if (!existsSync(path)) {
    out.push(`${kind}: absent (${path})`)
    continue
  }
  const text = readFileSync(path, 'utf8')
  const targets = linkTargets(text)
  for (const raw of text.split(/\r?\n/)) {
    for (const match of raw.matchAll(/(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^"',\s]*/g)) {
      const candidate = match[0].replaceAll('\\\\', '/').replaceAll('\\', '/').replace(/[\\/]+$/, '')
      if (candidate.length > 3) targets.add(candidate)
    }
  }
  for (const target of targets) {
    const exists = existsSync(target)
    const isOwnPointer = target.toLowerCase() === expected || target.toLowerCase().startsWith(`${expected}/`)
    out.push(`  ${kind}: ${target} exists=${exists} own=${isOwnPointer}`)
    if (!exists) fail(`${kind} still points at a missing directory: ${target}`)
    else if (!isOwnPointer && target.toLowerCase().includes(PLUGIN)) {
      fail(`${kind} points at ${target} instead of the current package ${source}`)
    }
  }
}

// 4. dsh only loads listed bundles, so a resolvable package still needs its row.
const manifestPath = join(PROFILE, 'package.json')
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const listed = bundles.includes(PLUGIN)
  out.push(`dsh.profile.bundles lists ${PLUGIN}: ${listed}`)
  if (!listed) fail(`${PLUGIN} is installed but absent from dsh.profile.bundles, so dsh never loads it`)
  const declared = (manifest.dependencies ?? {})[PLUGIN]
  out.push(`dependencies declares ${PLUGIN}: ${declared ?? '(none)'}`)
  if (declared === undefined) fail(`${PLUGIN} is not declared in the profile dependencies, so 'pnpm install' would delete the link`)
}

const installedLink = join(PROFILE, 'node_modules', PLUGIN)
if (existsSync(installedLink)) {
  const st = statSync(installedLink)
  out.push(`installed entry: ${installedLink} (directory=${st.isDirectory()})`)
  if (!st.isDirectory()) fail(`${installedLink} is not a directory the Host can read`)
} else {
  out.push(`installed entry: absent (${installedLink})`)
  // A junction whose target is gone still reports as a directory to PowerShell,
  // so name it explicitly: that dangling pointer is the usual root cause.
  try {
    const target = readlinkSync(installedLink)
    fail(`${installedLink} is a dangling link -> ${target} (the link target does not exist)`)
  } catch {
    // genuinely absent: already reported by the resolution check above
  }
}

const summary = failures.length === 0 ? 'OK: the profile can resolve and load this plugin' : `BROKEN: ${failures.length} problem(s)`
out.push(summary)
writeFileSync(RESULT_FILE, `${out.join('\n')}\n`, 'utf8')
console.log(out.join('\n'))
process.exit(failures.length === 0 ? 0 : 1)
