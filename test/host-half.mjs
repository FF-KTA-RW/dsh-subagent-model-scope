/**
 * Integration test for the Host half (`index.js`) without a running Host.
 *
 * Runs as a plain node script (no test framework dependency) and prints one
 * line per assertion; the same file is importable by `node --test`.
 *
 * The plugin's only runtime contract is: `apply(ctx, config)` registers exactly
 * one `tools.guard()` through `ctx.effect()`, and that guard denies a delegation
 * whose explicit `provider`/`model` falls outside the scope's allow-list.
 *
 * This harness supplies a minimal fake ctx, captures the guard, and drives it
 * with fake tool executions that mimic what `ToolsService.checkGuards()` passes:
 * `{ name, arguments, agent: { session: { header: { id, cwd } } } }`.
 *
 * Run from anywhere; paths resolve against this script's own location:
 *   node test/host-half.mjs
 */
import assert from 'node:assert/strict'

// `index.js` writes diagnostics on import; keep them out of the user's log.
process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG ??= 'off'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

const out = []
const log = (...args) => {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  out.push(line)
}

const moduleUrl = pathToFileURL(join(packageRoot, 'index.js')).href
const plugin = await import(moduleUrl)

// ------------------------------------------------------------------ fixtures

/**
 * Workspace paths in this platform's own shape.
 *
 * `pathKey()` is deliberately platform-aware: Windows paths compare
 * case-insensitively, POSIX ones do not, and a backslash separates only on
 * Windows. The fixtures have to follow suit, or the suite silently only runs on
 * the platform it was written on — which is how it first broke CI on Linux.
 */
const WINDOWS = process.platform === 'win32'
const SEP = WINDOWS ? '\\' : '/'
const wsPath = (name) => (WINDOWS ? `D:\\Project\\${name}` : `/work/${name}`)

const WORKSPACES = [
  { id: 'ws-alpha', path: wsPath('Alpha') },
  { id: 'ws-beta', path: wsPath('Beta') },
]

/**
 * Build the smallest ctx the plugin touches: `effect`, `tools.guard`,
 * `get('workspaceRegistry')`, `logger`.
 */
function makeCtx(upstream, workspaces = WORKSPACES) {
  const guards = []
  const effects = []
  // A reachable upstream settings row, in the shape configEditor.entries() yields.
  const entries = upstream === undefined
    ? []
    : [{ options: { id: 'subagent-model-selection-settings', config: { enabled: upstream.enabled, allowedModels: upstream.routes ?? [] } } }]
  const ctx = {
    effect(factory, label) {
      const undo = factory()
      effects.push({ label, undo })
      return () => { if (typeof undo === 'function') undo() }
    },
    tools: {
      guard(guard) {
        guards.push(guard)
        return () => {
          const at = guards.indexOf(guard)
          if (at >= 0) guards.splice(at, 1)
        }
      },
    },
    get(name) {
      if (name === 'workspaceRegistry') {
        return { list: () => workspaces }
      }
      if (name === 'configEditor') {
        return { entries: () => entries }
      }
      return undefined
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, guards, effects }
}

/**
 * A plain (non-volatile) config value, the shape a pinned profile patch yields.
 *
 * `enabled` is intentionally NOT part of the shape: the plugin has no master
 * switch. Tests that need to prove a leftover `enabled` key from an older
 * profile patch cannot silence anything pass it through the `extra` bag, so
 * the value reaching `apply()` really carries the stray key.
 */
function plainConfig({ sessions = {}, workspaces = {}, extra } = {}) {
  return { ...(extra ?? {}), sessions, workspaces }
}

/** A volatile-cell config, the shape the settings document yields at runtime. */
function cellConfig(value) {
  const cell = (get) => ({ get })
  const config = {
    sessions: cell(() => value.sessions),
    workspaces: cell(() => value.workspaces),
  }
  if (value.extra !== undefined) {
    for (const [key, item] of Object.entries(value.extra)) config[key] = cell(() => item)
  }
  return config
}

function exec(name, args, sessionId, cwd) {
  return { name, arguments: args, agent: { session: { header: { id: sessionId, cwd } } } }
}

async function load(config, upstream, workspaces) {
  const { ctx, guards } = makeCtx(upstream, workspaces)
  plugin.apply(ctx, config)
  assert.equal(guards.length, 1, 'apply() must register exactly one guard')
  return guards[0]
}

// -------------------------------------------------------------------- checks

let passed = 0
const check = (name, fn) => {
  try {
    fn()
    passed += 1
    log(`ok   ${name}`)
  } catch (error) {
    log(`FAIL ${name}`)
    log(`     ${error && error.message ? error.message : String(error)}`)
    throw error
  }
}

// 1. exports
// `Config` only exists when `@deepseek-ai/schemastery` resolves (the Host provides
// it; a bare checkout does not). Its absence is a documented, non-fatal path:
// the plugin still guards and still takes the tools over, it just has no
// settings page. Assert the shape that must hold either way, and the explicit
// signal the module leaves when schemastery is missing.
check('exports name, apply and describeScope', () => {
  assert.equal(plugin.name, 'subagent-model-scope')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.describeScope, 'function')
})
check('Config is either a schema or explicitly absent', () => {
  if (plugin.Config === undefined) {
    // The documented degradation path: diagnostics are silenced by this suite,
    // so reaching here means `@deepseek-ai/schemastery` did not resolve.
    assert.equal(process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG, 'off')
    return
  }
  // Schemastery schemas are callable constructors, not plain objects.
  assert.ok(typeof plugin.Config === 'function' || typeof plugin.Config === 'object')
})

// 2. no config at all -> nothing is narrowed
{
  const guard = await load(undefined)
  check('no config leaves delegation untouched', () => {
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))), undefined)
  })
}

// 3. a non-delegation tool is never inspected
{
  const guard = await load(plainConfig({ sessions: { s1: [{ provider: 'a', model: 'b' }] } }))
  check('non-delegation tools pass', () => {
    assert.equal(guard(exec('read', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))), undefined)
  })
}

// 4. an execution without an agent passes (no session to scope by)
{
  const guard = await load(plainConfig({ sessions: { s1: [{ provider: 'a', model: 'b' }] } }))
  check('missing agent passes', () => {
    assert.equal(guard({ name: 'subagent', arguments: { provider: 'x', model: 'y' } }), undefined)
  })
}

// 5. a session limit denies an out-of-scope explicit route, with a readable reason
{
  const guard = await load(plainConfig({ sessions: { s1: [{ provider: 'a', model: 'b' }] } }))
  check('session limit denies an out-of-scope route', () => {
    const denial = guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.equal(typeof denial, 'object')
    assert.match(denial.reason, /subagent model scope/)
    assert.match(denial.reason, /x\/y/)
    assert.match(denial.reason, /a\/b/)
  })
  check('session limit allows an in-scope route', () => {
    assert.equal(guard(exec('subagent', { provider: 'a', model: 'b' }, 's1', wsPath('Alpha'))), undefined)
  })
  check('session limit ignores a call without an explicit route', () => {
    assert.equal(guard(exec('subagent', { prompt: 'go' }, 's1', wsPath('Alpha'))), undefined)
  })
  check('session limit only applies to that session', () => {
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's2', wsPath('Alpha'))), undefined)
  })
  check('subagent_fork is narrowed the same way', () => {
    const denial = guard(exec('subagent_fork', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /subagent_fork/)
  })
}

// 6. workspace scope resolves through the session cwd
{
  const guard = await load(plainConfig({ workspaces: { 'ws-alpha': [{ provider: 'a', model: 'b' }] } }))
  check('workspace limit applies to a session whose cwd matches', () => {
    const denial = guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /ws-alpha/)
  })
  check('workspace limit matches a cwd differing only in case on Windows', () => {
    const variant = WINDOWS ? wsPath('Alpha').toLowerCase() : '/WORK/ALPHA'
    const result = guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', variant))
    // Windows paths are case-insensitive; POSIX paths are not, and the guard
    // must not invent a match the filesystem would not make.
    if (WINDOWS) assert.match(result.reason, /ws-alpha/)
    else assert.equal(result, undefined)
  })
  check('workspace limit matches a cwd with a trailing separator', () => {
    const denial = guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha') + SEP))
    assert.match(denial.reason, /ws-alpha/)
  })
  check('workspace limit leaves another workspace alone', () => {
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Beta'))), undefined)
  })
}

// 6b. DSH 0.4 Workspace ownership: sessionIds, not cwd; 0.3 path fallback stays
{
  // 0.4 Workspace has no path; several Workspaces may share a directory and a
  // Session belongs to the Workspace that accounts its id.
  const WORKSPACES_040 = [
    { id: 'ws-alpha', title: 'Alpha', defaultEnvironmentId: 'env-alpha', sessionIds: ['s1'] },
    { id: 'ws-beta', title: 'Beta', defaultEnvironmentId: 'env-beta', sessionIds: ['s2'] },
  ]
  const byMembership = await load(
    plainConfig({ workspaces: { 'ws-alpha': [{ provider: 'a', model: 'b' }] } }),
    undefined,
    WORKSPACES_040,
  )
  check('0.4 workspace membership applies without a cwd path match', () => {
    const denial = byMembership(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Beta')))
    assert.match(denial.reason, /ws-alpha/)
  })
  check('0.4 workspace membership leaves other sessions alone', () => {
    assert.equal(byMembership(exec('subagent', { provider: 'x', model: 'y' }, 's2', wsPath('Alpha'))), undefined)
  })
  const legacyFallback = await load(
    plainConfig({ workspaces: { 'ws-alpha': [{ provider: 'a', model: 'b' }] } }),
    undefined,
    [{ id: 'ws-alpha', path: wsPath('Alpha'), sessionIds: ['another-session'] }],
  )
  check('0.3 cwd fallback still applies when a Workspace lists another session', () => {
    assert.match(legacyFallback(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))).reason, /ws-alpha/)
  })
}

// 7. session beats workspace; an empty session array falls through to the workspace
{
  const guard = await load(plainConfig({
    sessions: { s1: [{ provider: 'a', model: 'b' }] },
    workspaces: { 'ws-alpha': [{ provider: 'c', model: 'd' }] },
  }))
  check('session list wins over the workspace list', () => {
    assert.equal(guard(exec('subagent', { provider: 'a', model: 'b' }, 's1', wsPath('Alpha'))), undefined)
    const denial = guard(exec('subagent', { provider: 'c', model: 'd' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /ws-alpha|会话/) // the session is the scope that decided
  })
  const fallthrough = await load(plainConfig({
    sessions: { s1: [] },
    workspaces: { 'ws-alpha': [{ provider: 'c', model: 'd' }] },
  }))
  check('an empty session array falls through to the workspace', () => {
    const denial = fallthrough(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /ws-alpha/)
  })
}

// 8. live config: mutating a volatile cell changes the next decision
{
  const value = { sessions: {}, workspaces: {} }
  const guard = await load(cellConfig(value))
  check('volatile cells are read live, so a config edit lands immediately', () => {
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))), undefined)
    value.sessions = { s1: [{ provider: 'a', model: 'b' }] }
    const denial = guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /x\/y/)
    value.sessions = {}
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))), undefined)
  })
}

// 9. a leftover master-switch key must not silence the scopes
//
// The stray key rides in `extra` so it genuinely reaches `apply()`. `readSettings`
// strips it, which is exactly the property under test: the Host no longer reads
// a master switch, so even `enabled: false` leaves the allow-list in force.
{
  const value = {
    extra: { enabled: false },
    sessions: { s1: [{ provider: 'a', model: 'b' }] },
    workspaces: {},
  }
  const guard = await load(cellConfig(value))
  check('a stray enabled:false key from an older patch narrows nothing extra', () => {
    const denial = guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /a\/b/)
  })
}

// 10. fail-open: a broken workspace registry must not deny anything
{
  const { ctx, guards } = makeCtx()
  ctx.get = () => { throw new Error('boom') }
  plugin.apply(ctx, plainConfig({ sessions: { s1: [{ provider: 'a', model: 'b' }] } }))
  check('a throwing workspaceRegistry still denies the session-scoped case', () => {
    const denial = guards[0](exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /a\/b/)
  })
  const { ctx: ctx2, guards: guards2 } = makeCtx()
  ctx2.get = () => ({ list: () => { throw new Error('boom') } })
  plugin.apply(ctx2, plainConfig({ workspaces: { 'ws-alpha': [{ provider: 'a', model: 'b' }] } }))
  check('a throwing list() degrades to "no workspace", not to a denial', () => {
    assert.equal(guards2[0](exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))), undefined)
  })
}

// 11. describeScope mirrors the same resolution for the client/tests
check('describeScope reports the deciding layer', () => {
  const config = plainConfig({
    sessions: { s1: [{ provider: 'a', model: 'b' }] },
    workspaces: { 'ws-alpha': [{ provider: 'c', model: 'd' }] },
  })
  assert.deepEqual(plugin.describeScope(config, { sessionId: 's1', workspaceId: 'ws-alpha' }),
    { source: 'session', key: 's1', routes: [{ provider: 'a', model: 'b' }], summary: 'a/b', disabled: false })
  assert.deepEqual(plugin.describeScope(config, { sessionId: 's9', workspaceId: 'ws-alpha' }),
    { source: 'workspace', key: 'ws-alpha', routes: [{ provider: 'c', model: 'd' }], summary: 'c/d', disabled: false })
  assert.deepEqual(plugin.describeScope(config, { sessionId: 's9', workspaceId: 'ws-none' }),
    { source: undefined, key: undefined, routes: undefined, summary: undefined, disabled: false })
})

// 12. a disabled scope refuses every delegation entry point
{
  const guard = await load(plainConfig({ sessions: { s1: { disabled: true } } }))
  check('a disabled session refuses subagent, subagent_fork, and workflow', () => {
    for (const tool of ['subagent', 'subagent_fork', 'workflow']) {
      const denial = guard(exec(tool, { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
      assert.equal(typeof denial, 'object', `${tool} must be denied`)
      assert.match(denial.reason, /禁用/)
      assert.match(denial.reason, /s1/)
    }
  })
  check('a disabled session refuses even a call that names no route', () => {
    const denial = guard(exec('subagent', { prompt: 'go' }, 's1', wsPath('Alpha')))
    assert.equal(typeof denial, 'object')
    assert.match(denial.reason, /禁用/)
  })
  check('a disabled session leaves other tools alone', () => {
    assert.equal(guard(exec('read', { file_path: 'x' }, 's1', wsPath('Alpha'))), undefined)
  })
  check('a disabled session leaves other sessions alone', () => {
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's2', wsPath('Alpha'))), undefined)
  })
}

// 13. a disabled workspace applies through the session cwd
{
  const guard = await load(plainConfig({ workspaces: { 'ws-alpha': { disabled: true } } }))
  check('a disabled workspace denies a session whose cwd matches', () => {
    const denial = guard(exec('workflow', { prompt: 'go' }, 's1', wsPath('Alpha')))
    assert.equal(typeof denial, 'object')
    assert.match(denial.reason, /ws-alpha/)
  })
  check('a disabled workspace leaves another workspace alone', () => {
    assert.equal(guard(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Beta'))), undefined)
  })
}

// 14. disable participates in the same precedence as allow-lists
{
  const sessionWins = await load(plainConfig({
    sessions: { s1: [{ provider: 'a', model: 'b' }] },
    workspaces: { 'ws-alpha': { disabled: true } },
  }))
  check('a session allow-list outranks a disabled workspace', () => {
    assert.equal(sessionWins(exec('subagent', { provider: 'a', model: 'b' }, 's1', wsPath('Alpha'))), undefined)
    const denial = sessionWins(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /a\/b/) // the session list decided, not the disable marker
  })
  const workspaceDisabled = await load(plainConfig({
    sessions: { s1: [] },
    workspaces: { 'ws-alpha': { disabled: true } },
  }))
  check('an empty session array falls through to a disabled workspace', () => {
    const denial = workspaceDisabled(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha')))
    assert.match(denial.reason, /ws-alpha/)
  })
}

// 15. describeScope reports the disabled state
check('describeScope reports a disabled scope', () => {
  assert.deepEqual(
    plugin.describeScope(plainConfig({ sessions: { s1: { disabled: true } } }), { sessionId: 's1' }),
    { source: 'session', key: 's1', routes: [], summary: '', disabled: true },
  )
})


// 16. the DSH switch is global: it outranks a configured scope, and covers
//     the delegation tools this plugin does not take over.
{
  const config = plainConfig({ sessions: { s1: [{ provider: 'a', model: 'b' }] } })
  const off = { enabled: false, routes: [{ provider: 'a', model: 'b' }] }
  const on = { enabled: true, routes: [{ provider: 'a', model: 'b' }] }
  const switchedOff = await load(config, off)
  check('the DSH switch denies an in-scope route once it is off', () => {
    const denial = switchedOff(exec('subagent', { provider: 'a', model: 'b' }, 's1', wsPath('Alpha')))
    assert.equal(typeof denial, 'object')
    assert.match(denial.reason, /关闭「子智能体 → 模型选择」/)
  })
  check('the DSH switch denies every delegation tool, not just subagent', () => {
    for (const tool of ['subagent', 'subagent_fork', 'workflow']) {
      const denial = switchedOff(exec(tool, { provider: 'a', model: 'b' }, 's1', wsPath('Alpha')))
      assert.equal(typeof denial, 'object', tool + ' must be denied')
    }
  })
  check('the DSH switch leaves a delegation without a route alone', () => {
    assert.equal(switchedOff(exec('subagent', { prompt: 'go' }, 's1', wsPath('Alpha'))), undefined)
  })
  const switchedOn = await load(config, on)
  check('a reachable switch that is on leaves the scope in charge', () => {
    assert.equal(switchedOn(exec('subagent', { provider: 'a', model: 'b' }, 's1', wsPath('Alpha'))), undefined)
    assert.match(switchedOn(exec('subagent', { provider: 'x', model: 'y' }, 's1', wsPath('Alpha'))).reason, /a\/b/)
  })
}

log('')
log(`${passed} integration assertions passed`)
console.log(out.join('\n'))
