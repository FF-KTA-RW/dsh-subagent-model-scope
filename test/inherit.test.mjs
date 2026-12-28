/**
 * Inheritance from the DSH settings page when neither layer is configured.
 *
 * The settings page shows the live list from `subagent-model-selection-settings`
 * and labels an unconfigured scope "inherit". This suite pins the runtime half of
 * that promise: an unconfigured scope must follow the settings as they are now,
 * not the policy frozen into the Session at creation.
 *
 * Three shapes are covered, because they are three different decisions:
 *   - row present, selection on   -> the live allow-list decides
 *   - row present, selection off  -> only the parent route may be requested
 *   - row unreachable             -> only the parent route is left (0.3.0 has no frozen policy)
 *
 * Run from anywhere:  node test/inherit.test.mjs
 */
import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// index.js writes diagnostics on import; keep them out of the user's log.
process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG ??= 'off'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const { policyForScope, readUpstreamSnapshot } = await import(pathToFileURL(join(packageRoot, 'index.js')).href)
const { createDiscoveryTool, createDelegationTool } = await import(pathToFileURL(join(packageRoot, 'takeover.js')).href)
const { defineTool, parentModelSelection, delegationDepthOf } = await import(pathToFileURL(join(packageRoot, 'inline-helpers.js')).href)

const A = { provider: 'p', model: 'model-a' }
const B = { provider: 'p', model: 'model-b' }
const helpers = { defineTool, parentModelSelection, delegationDepthOf }

/** A ctx exposing the live settings row, the LLM and the subagent services. */
function makeCtx({ found = true, enabled = true, routes = [], workspaces = [] } = {}) {
  const entries = found
    ? [{ options: { id: 'subagent-model-selection-settings', config: { enabled, allowedModels: routes } } }]
    : []
  const provider = { agentRouteDefaults: undefined }
  return {
    get(name) {
      if (name === 'configEditor') return { entries: () => entries }
      if (name === 'workspaceRegistry') return { list: () => workspaces }
      if (name === 'llm') {
        return {
          listProviders: async () => [{ id: 'p', name: 'Provider P' }],
          listModels: async () => [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }],
          resolveModelInfo: async (_provider, model) => ({ id: model, name: model }),
          resolveCallConfig: async () => ({}),
        }
      }
      if (name === 'subagents') {
        // One stable provider object: the tool re-reads it after the preflight and
        // compares identity, exactly as upstream does.
        return {
          getProvider: () => provider,
          resolveMaxDepth: () => undefined,
          startActivation: async () => ({ name: 'child-agent' }),
        }
      }
      return undefined
    },
  }
}

/** A Session whose log froze the allow-list at creation. */
function makeAgent(frozen, selection = A) {
  const session = {
    header: { id: 's1', cwd: '/work/Alpha' },
    // Deliberately stale: a model switch records a new selection before the next request header.
    requestHeader: () => ({ config: { provider: 'p', model: 'model-a' } }),
    ownEvents: () => (frozen === undefined ? [] : [{ type: 'subagent/model-selection-policy', data: { allowedModels: frozen } }]),
  }
  return { name: 'lead', session, model: { current: () => selection }, options: { provider: 'p', model: 'model-a' } }
}

const signal = { throwIfAborted() {}, aborted: false }
function tools(ctx, pluginConfig) {
  const options = {
    config: { provider: 'spawn', toolName: 'subagent' },
    helpers,
    policyFor: (agent) => policyForScope(ctx, pluginConfig, agent.session, undefined),
    onDiagnostic: () => {},
  }
  return {
    discovery: createDiscoveryTool(ctx, options),
    delegation: createDelegationTool(ctx, options),
  }
}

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

const delegate = (ctx, agent, route, pluginConfig) => tools(ctx, pluginConfig).delegation.execute(
  { description: 'x', prompt: 'y', provider: route.provider, model: route.model },
  { agent, signal },
)

// 1. settings row present and selection on: the live list wins over the frozen one
{
  const ctx = makeCtx({ enabled: true, routes: [A, B] })
  const agent = makeAgent([A]) // the Session was created when only A was allowed
  const policy = policyForScope(ctx, undefined, agent.session, undefined)
  await check('an unconfigured scope reports the live DSH list', () => {
    assert.equal(policy.source, 'upstream')
    assert.equal(policy.selectionEnabled, true)
    assert.deepEqual(policy.routes, [A, B])
  })
  await check('readUpstreamSnapshot reports the row as found', () => {
    assert.deepEqual(readUpstreamSnapshot(ctx), { found: true, enabled: true, routes: [A, B] })
  })
  await check('a model added to the settings after creation is advertised', async () => {
    const out = await tools(ctx).discovery.execute({ provider: 'p' }, { agent, signal })
    assert.match(out, /model-b/)
  })
  await check('a model added to the settings after creation may be delegated to', async () => {
    const result = await delegate(ctx, agent, B)
    assert.deepEqual(result, { kind: 'activation', name: 'child-agent' })
  })
}

// 2. row present and on, but a model was removed: it stops being usable
{
  const ctx = makeCtx({ enabled: true, routes: [A] })
  const agent = makeAgent([A, B]) // created when B was still allowed
  await check('a model removed from the settings is no longer advertised', async () => {
    const out = await tools(ctx).discovery.execute({ provider: 'p' }, { agent, signal })
    assert.doesNotMatch(out, /model-b/)
  })
  await check('a model removed from the settings may no longer be delegated to', async () => {
    await assert.rejects(delegate(ctx, agent, B), /DSH 设置允许的子代理模型/)
  })
}

// 3. row present, selection switched off: the parent route is the only one left
{
  const ctx = makeCtx({ enabled: false, routes: [A, B] })
  const agent = makeAgent([A, B])
  const policy = policyForScope(ctx, undefined, agent.session, undefined)
  await check('selection off yields selectionEnabled:false and no explicit routes', () => {
    assert.equal(policy.selectionEnabled, false)
    assert.deepEqual(policy.routes, [])
  })
  await check('selection off advertises the parent route only', async () => {
    const out = await tools(ctx).discovery.execute({ provider: 'p' }, { agent, signal })
    assert.match(out, /model-a/)
  })
  await check('selection off refuses another route', async () => {
    await assert.rejects(delegate(ctx, agent, B), /not allowed for this Session/)
  })
}

// 3b. The parent route is Agent.model.current(), not the last request header.
//     A model switch records its selection before the next request header exists.
{
  const ctx = makeCtx({ enabled: false, routes: [A, B] })
  const agent = makeAgent([A], B) // requestHeader still says A; model.current() is pending B
  await check('a pending parent selection is used instead of the last request header', async () => {
    assert.deepEqual(parentModelSelection(agent), B)
    const out = await tools(ctx).discovery.execute({ provider: 'p' }, { agent, signal })
    assert.match(out, /model-b/)
    assert.doesNotMatch(out, /model-a/)
  })
  await check('a pending parent selection is accepted as the only route when selection is off', async () => {
    assert.deepEqual(await delegate(ctx, agent, B), { kind: 'activation', name: 'child-agent' })
  })
}

// 4. row unreachable: no opinion, upstream's frozen policy stays authoritative
{
  const ctx = makeCtx({ found: false })
  // 0.3.0 no longer reads this old event; it must not widen an unreachable setting.
  const agent = makeAgent([B])
  await check('an unreachable settings row means no opinion', () => {
    assert.equal(policyForScope(ctx, undefined, agent.session, undefined), undefined)
  })
  await check('an unreachable settings row leaves only the parent route (old frozen event ignored)', async () => {
    const out = await tools(ctx).discovery.execute({ provider: 'p' }, { agent, signal })
    assert.match(out, /model-a/)
    assert.doesNotMatch(out, /model-b/)
  })
  await check('an unreachable settings row refuses another explicit route', async () => {
    await assert.rejects(delegate(ctx, agent, B), /not allowed for this Session/)
  })
}


// 5. a configured scope never overrides the DSH switch: off means parent route only
{
  const ctx = makeCtx({ enabled: false, routes: [A, B], workspaces: [{ id: 'w1', path: '/work/Alpha' }] })
  const agent = makeAgent([A])
  const config = { workspaces: { w1: [A, B] } }
  const policy = policyForScope(ctx, config, agent.session, undefined)
  await check('a configured scope still honours the DSH selection switch', () => {
    assert.equal(policy.source, 'workspace')
    assert.equal(policy.selectionEnabled, false)
    assert.deepEqual(policy.routes, [])
  })
  await check('a configured scope cannot delegate when the DSH switch is off', async () => {
    await assert.rejects(delegate(ctx, agent, B, config), /not allowed for this Session/)
  })
  await check('a configured scope advertises the parent route only when the switch is off', async () => {
    const out = await tools(ctx, config).discovery.execute({ provider: 'p' }, { agent, signal })
    assert.match(out, /model-a/)
    assert.doesNotMatch(out, /model-b/)
  })
}

// 6. an explicit disable still outranks the switch, and the switch never widens a scope
{
  const ctx = makeCtx({ enabled: false, routes: [A, B], workspaces: [{ id: 'w1', path: '/work/Alpha' }] })
  const agent = makeAgent([A])
  const disabled = { workspaces: { w1: { disabled: true } } }
  await check('a disabled scope keeps refusing when the DSH switch is also off', () => {
    const policy = policyForScope(ctx, disabled, agent.session, undefined)
    assert.equal(policy.disabled, true)
  })
  await check('a configured allow-list cannot widen a switched-off DSH setting', async () => {
    const onCtx = makeCtx({ enabled: false, routes: [A], workspaces: [{ id: 'w1', path: '/work/Alpha' }] })
    const config = { workspaces: { w1: [A, B] } }
    await assert.rejects(delegate(onCtx, agent, B, config), /not allowed for this Session/)
  })
}

console.log(checks.join('\n'))
const failed = checks.filter((line) => line.startsWith('not ok')).length
if (failed > 0) process.exit(1)
console.log('')
console.log(checks.filter((line) => line.startsWith('ok -')).length + ' inheritance assertions passed')
