/**
 * DSH 0.3.0-rc.2 contract tests for the Host half.
 *
 * The older suites cover scoping and policy. This file pins the interfaces that
 * changed with the 0.3.0 tool-registry roots release: ToolDefinition.guidance /
 * host, live subagentModelSelection.defaultRoute(), empty-string route fields,
 * and depth lookup without ctx.tools.get visibility checks.
 *
 * Run: node test/compat-030.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG ??= 'off'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
const index = await import(pathToFileURL(join(packageRoot, 'index.js')).href)
const takeover = await import(pathToFileURL(join(packageRoot, 'takeover.js')).href)
const helpers = await import(pathToFileURL(join(packageRoot, 'inline-helpers.js')).href)

const A = { provider: 'p', model: 'model-a' }
const B = { provider: 'p', model: 'model-b' }
const SIGNAL = { aborted: false, throwIfAborted() {} }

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

function makeAgent() {
  return {
    name: 'lead',
    session: {
      header: { id: 's1', cwd: '/work/Alpha', delegationDepth: 0 },
      requestHeader: () => ({ config: { provider: 'p', model: 'model-a' } }),
    },
    options: { provider: 'p', model: 'model-a' },
    model: { current: () => ({ provider: 'p', model: 'model-a' }) },
  }
}

function makeCtx({ found = true, enabled = true, routes = [A, B], defaultRoute, starts = [] } = {}) {
  const entries = found
    ? [{ options: { id: 'subagent-model-selection-settings', config: { enabled, allowedModels: routes } } }]
    : []
  const provider = { agentRouteDefaults: undefined, continuable: true }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return { entries: () => entries }
      if (name === 'workspaceRegistry') return { list: () => [] }
      if (name === 'llm') return {
        resolveCallConfig: async () => ({}),
        listProviders: async () => [{ id: 'p', name: 'Provider P' }],
        listModels: async () => [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }],
        resolveModelInfo: async (_provider, model) => ({ id: model, name: model }),
      }
      if (name === 'subagents') return {
        maxActiveSubagents: 8,
        getProvider: () => provider,
        resolveMaxDepth: () => undefined,
        startActivation: async (spec) => { starts.push(spec); return { name: 'child-agent' } },
      }
      if (name === 'subagentModelSelection' && defaultRoute !== undefined) return { defaultRoute: () => defaultRoute }
      return undefined
    },
  }
  return { ctx, starts }
}

function buildTools(ctx, policyFor) {
  const options = {
    config: { provider: 'spawn', toolName: 'subagent' },
    helpers,
    policyFor: policyFor ?? ((agent) => index.policyForScope(ctx, undefined, agent.session, undefined)),
    onDiagnostic: () => {},
  }
  return {
    delegation: takeover.createDelegationTool(ctx, options),
    discovery: takeover.createDiscoveryTool(ctx, options),
  }
}

await check('package.json declares both supported runtime lines and the 0.2.1 version', () => {
  assert.equal(pkg.version, '0.2.1')
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0')
})
await check('empty route fields are treated as omitted', () => {
  assert.equal(typeof takeover.delegationModelRequest, 'function')
  assert.deepEqual(takeover.delegationModelRequest({ provider: '', model: 'model-b', reasoning_effort: '' }), { model: 'model-b' })
})
await check('delegation definition carries 0.3.0 guidance and host: independent', () => {
  const { ctx } = makeCtx()
  const { delegation } = buildTools(ctx)
  assert.equal(delegation.host, 'independent')
  assert.equal(delegation.guidance.section, 'tool:subagent')
  assert.equal(delegation.guidance.order, 'TOOL_SUBAGENT')
  assert.match(delegation.guidance.retirement, /no longer available/)
  const text = delegation.guidance.text(['subagent', 'subagent_fork'])
  assert.match(text, /`subagent` or `subagent_fork`/)
  assert.match(text, /concurrency limit of all the subagents is 8/)
})
await check('discovery definition is host: independent', () => {
  const { ctx } = makeCtx()
  const { discovery } = buildTools(ctx)
  assert.equal(discovery.host, 'independent')
})
await check('depth context works without ctx.tools.get visibility', () => {
  const { ctx } = makeCtx()
  const { delegation, discovery } = buildTools(ctx)
  const contexts = []
  const scope = {
    get(name) {
      if (name === 'tools') return { register: () => () => {} }
      if (name === 'systemPrompt') return {
        getContextOrder: () => 0,
        context(spec) { contexts.push(spec); return () => {} },
      }
      if (name === 'subagents') return { resolveMaxDepth: () => 1 }
      return ctx.get(name)
    },
  }
  const agent = { ...makeAgent(), ctx: scope, options: { provider: 'p', model: 'model-a', subagentDepth: 1 } }
  takeover.installInAgent(agent, { delegation, discovery }, {
    toolName: 'subagent',
    maxDepth: 1,
    delegationDepthOf: helpers.delegationDepthOf,
    onDiagnostic: () => {},
  })
  const spec = contexts.find((item) => item.name === 'tool:subagent:depth')
  assert.ok(spec, 'depth context should be registered')
  assert.match(spec.text({ agent, scope: agent }), /Delegation depth for `subagent`/)
})
await check('without settings row discovery falls back to the parent route only', async () => {
  const { ctx } = makeCtx({ found: false })
  const agent = makeAgent()
  const { discovery } = buildTools(ctx)
  const out = await discovery.execute({ provider: 'p' }, { agent, signal: SIGNAL })
  assert.match(out, /model-a/)
  assert.doesNotMatch(out, /model-b/)
})
await check('defaultRoute is applied on a route-less delegation', async () => {
  const starts = []
  const { ctx } = makeCtx({ defaultRoute: B, starts })
  const agent = makeAgent()
  const { delegation } = buildTools(ctx)
  const out = await delegation.execute({ description: 'x', prompt: 'y' }, { agent, signal: SIGNAL })
  assert.deepEqual(out, { kind: 'activation', name: 'child-agent' })
  assert.equal(starts.length, 1)
  assert.equal(starts[0].agentOptions.provider, 'p')
  assert.equal(starts[0].agentOptions.model, 'model-b')
  assert.equal(Object.hasOwn(starts[0].agentOptions, 'reasoningEffort'), true)
})

console.log(checks.join('\n'))
const failed = checks.filter((line) => line.startsWith('not ok')).length
if (failed > 0) process.exit(1)
console.log('')
console.log(checks.filter((line) => line.startsWith('ok -')).length + ' compatibility assertions passed')
