/**
 * DSH 0.4.0-rc.1 contract tests for the cross-version compatibility layer.
 *
 * 0.4 owns Workspace membership through Workspace.sessionIds (Workspace.path is
 * gone) and reads the parent route through Agent.model.current(). This suite
 * pins those two shapes while keeping the older fixtures in the 0.3 suite.
 *
 * Run: node test/compat-040.test.mjs
 */
import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG ??= 'off'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const index = await import(pathToFileURL(join(packageRoot, 'index.js')).href)
const takeover = await import(pathToFileURL(join(packageRoot, 'takeover.js')).href)
const helpers = await import(pathToFileURL(join(packageRoot, 'inline-helpers.js')).href)

const A = { provider: 'p', model: 'model-a' }
const B = { provider: 'p', model: 'model-b' }

const checks = []
async function check(name, run) {
  try {
    await run()
    checks.push('ok - ' + name)
  } catch (error) {
    checks.push('not ok - ' + name)
    checks.push('     ' + (error && error.message ? error.message : String(error)))
    throw error
  }
}

// 0.4 Workspace shape: id + defaultEnvironmentId + sessionIds, no path.
function ctxWithWorkspace04(sessionId) {
  const entries = [{
    options: {
      id: 'subagent-model-selection-settings',
      config: { enabled: true, allowedModels: [A, B] },
    },
  }]
  const workspaces = [{ id: 'ws-1', title: 'W', defaultEnvironmentId: 'env-1', sessionIds: [sessionId] }]
  return {
    get(name) {
      if (name === 'configEditor') return { entries: () => entries }
      if (name === 'workspaceRegistry') return { list: () => workspaces }
      return undefined
    },
  }
}

await check('0.4 workspace membership selects the workspace scope in policyForScope', () => {
  const ctx = ctxWithWorkspace04('s1')
  const config = { workspaces: { 'ws-1': [A] }, sessions: {} }
  const policy = index.policyForScope(ctx, config, { header: { id: 's1', cwd: '/not/ws-1' } }, undefined)
  assert.equal(policy.source, 'workspace')
  assert.deepEqual(policy.routes, [A])
})

// 0.4 subagent children are not listed in a Workspace's sessionIds: follow their
// parentSession lineage to the first ancestor the Workspace accounts (the same
// ownership source the upstream fork path uses).
const ROOT = { header: { id: 'root', cwd: '/work/A' } }
const CHILD = { header: { id: 'child', cwd: '/work/A', parentSession: 'root', origin: 'subagent' } }
const GRANDCHILD = { header: { id: 'grandchild', cwd: '/work/A', parentSession: 'child', origin: 'subagent' } }
function ctxWithSubagentLineage() {
  const sessions = new Map([['root', ROOT], ['child', CHILD], ['grandchild', GRANDCHILD]])
  const base = ctxWithWorkspace04('root')
  return {
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      return base.get(name)
    },
  }
}

await check('a 0.4 subagent child follows its creator Workspace through the parent lineage', () => {
  const config = { workspaces: { 'ws-1': [A] }, sessions: {} }
  // CHILD uses the session object we already hold (no sessions service needed);
  // GRANDCHILD also needs the live store to reach the intermediate CHILD header.
  for (const [session, ctx] of [[CHILD, ctxWithWorkspace04('root')], [GRANDCHILD, ctxWithSubagentLineage()]]) {
    const policy = index.policyForScope(ctx, config, session, undefined)
    assert.equal(policy.source, 'workspace')
    assert.deepEqual(policy.routes, [A])
  }
})

await check('parentModelSelection reads Agent.model.current() even when requestHeader is stale', () => {
  const agent = {
    session: { requestHeader: () => ({ config: { provider: 'p', model: 'model-a' } }) },
    model: { current: () => B },
  }
  assert.deepEqual(helpers.parentModelSelection(agent), B)
})
await check('an incomplete parent selection is denied without a TypeError', () => {
  assert.throws(
    () => takeover.assertAllowedModelSelection(undefined, undefined, A),
    (error) => error instanceof Error && !(error instanceof TypeError) && /parent route/.test(error.message),
  )
})

// 0.4 (and 0.3 too) resolveModelInfo().reasoning.efforts is an array of
// LlmReasoningEffortInfo objects { id, name, description? }, not strings.
// Formatting those objects with a template literal renders [object Object].
await check('reasoning effort objects are rendered by id and name (no [object Object])', async () => {
  const modelInfo = {
    id: 'model-a',
    name: 'Model A',
    reasoning: {
      efforts: [
        { id: 'low', name: 'Low', description: 'Straightforward' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'low',
    },
  }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return { entries: () => [{ options: { id: 'subagent-model-selection-settings', config: { enabled: true, allowedModels: [A] } } }] }
      if (name === 'workspaceRegistry') return { list: () => [] }
      if (name === 'llm') return {
        listProviders: async () => [{ id: 'p', name: 'Provider P' }],
        listModels: async () => [{ id: 'model-a', name: 'Model A' }],
        resolveModelInfo: async () => modelInfo,
      }
      return undefined
    },
  }
  const agent = { session: { header: { id: 's1', cwd: '/work' } }, model: { current: () => A } }
  const discovery = takeover.createDiscoveryTool(ctx, {
    config: { provider: 'spawn', toolName: 'subagent' },
    helpers,
    policyFor: (a) => index.policyForScope(ctx, undefined, a.session, undefined),
    onDiagnostic: () => {},
  })
  const out = await discovery.execute({ provider: 'p', model: 'model-a' }, { agent, signal: { aborted: false, throwIfAborted() {} } })
  assert.doesNotMatch(out, /\[object Object\]/)
  assert.match(out, /low \(default\) — Low: Straightforward/)
  assert.match(out, /high — High/)
})

console.log(checks.join('\n'))
const failed = checks.filter((line) => line.startsWith('not ok')).length
if (failed > 0) process.exit(1)
console.log('')
console.log(checks.filter((line) => line.startsWith('ok -')).length + ' compatibility assertions passed')
