/**
 * Assertions for `scope-policy.js` — the pure functions both halves share.
 *
 * Plain `node:assert` runner, no test framework: `node test/scope-policy.test.mjs`.
 */
import assert from 'node:assert/strict'
import {
  assertRouteAllowed,
  disabledLabel,
  firstRoute,
  formatRoutes,
  normalizeRoute,
  normalizeRoutes,
  readCell,
  readScopeSlot,
  resolveScopeRoutes,
  routeKey,
} from '../scope-policy.js'

const p = (provider, model) => ({ provider, model })
let passed = 0
const check = (name, fn) => {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

check('routeKey separates provider and model without collision', () => {
  assert.equal(routeKey(p('a', 'b')), 'a\u0000b')
  assert.notEqual(routeKey(p('a', 'b')), routeKey(p('ab', '')))
})

check('normalizeRoute trims and rejects unusable values', () => {
  assert.deepEqual(normalizeRoute({ provider: ' a ', model: ' m ' }), p('a', 'm'))
  assert.equal(normalizeRoute({ provider: '', model: 'm' }), undefined)
  assert.equal(normalizeRoute({ provider: 'a' }), undefined)
  assert.equal(normalizeRoute(null), undefined)
  assert.equal(normalizeRoute('a/m'), undefined)
  assert.equal(normalizeRoute([p('a', 'm')]), undefined)
})

check('normalizeRoutes drops repeats and keeps order', () => {
  assert.deepEqual(
    normalizeRoutes([p('a', 'm'), p('a', 'm'), { provider: '', model: 'x' }, p('b', 'n')]),
    [p('a', 'm'), p('b', 'n')],
  )
  assert.deepEqual(normalizeRoutes(undefined), [])
  assert.deepEqual(normalizeRoutes('nope'), [])
})

check('readCell unwraps a volatile cell and tolerates a plain value', () => {
  assert.deepEqual(readCell({ get: () => [p('a', 'm')] }, []), [p('a', 'm')])
  assert.deepEqual(readCell([p('a', 'm')], []), [p('a', 'm')])
  assert.deepEqual(readCell(undefined, 'fallback'), 'fallback')
  assert.equal(readCell({ get: () => { throw new Error('x') } }, 'fallback'), 'fallback')
})

check('session scope wins over workspace scope', () => {
  const resolved = resolveScopeRoutes(
    { sessions: { s1: [p('s', 'm')] }, workspaces: { w1: [p('w', 'm')] } },
    { sessionId: 's1', workspaceId: 'w1' },
  )
  assert.equal(resolved.source, 'session')
  assert.equal(resolved.key, 's1')
  assert.deepEqual(resolved.routes, [p('s', 'm')])
})

check('workspace scope applies when the session has no entry', () => {
  const resolved = resolveScopeRoutes(
    { sessions: {}, workspaces: { w1: [p('w', 'm')] } },
    { sessionId: 's1', workspaceId: 'w1' },
  )
  assert.equal(resolved.source, 'workspace')
  assert.deepEqual(resolved.routes, [p('w', 'm')])
})

check('an empty session list falls through instead of denying everything', () => {
  const resolved = resolveScopeRoutes(
    { sessions: { s1: [] }, workspaces: { w1: [p('w', 'm')] } },
    { sessionId: 's1', workspaceId: 'w1' },
  )
  assert.equal(resolved.source, 'workspace')
})

check('no configuration means no plugin limit', () => {
  const resolved = resolveScopeRoutes({ sessions: {}, workspaces: {} }, { sessionId: 's', workspaceId: 'w' })
  assert.equal(resolved.routes, undefined)
  assert.equal(resolved.source, undefined)
  assert.equal(resolved.disabled, false)
  assert.deepEqual(resolveScopeRoutes(undefined, {}), { routes: undefined, source: undefined, key: undefined, disabled: false })
})

check('a stray enabled:false key no longer neutralises stored scopes', () => {
  // The plugin master switch is gone: `enabled` is no longer part of the Config,
  // and a leftover key from an older profile patch must not be able to silence
  // every scope. The stored allow-list wins regardless.
  const resolved = resolveScopeRoutes(
    { enabled: false, sessions: { s1: [p('s', 'm')] }, workspaces: {} },
    { sessionId: 's1' },
  )
  assert.equal(resolved.source, 'session')
  assert.equal(resolved.disabled, false)
  assert.deepEqual(resolved.routes, [p('s', 'm')])
})

check('routes inside the effective set are accepted', () => {
  const resolved = { routes: [p('a', 'm')], source: 'session', key: 's1' }
  assertRouteAllowed(resolved, p('a', 'm'), 'subagent')
})

check('routes outside the effective set are rejected with an actionable message', () => {
  const resolved = { routes: [p('a', 'm'), p('b', 'n')], source: 'session', key: 's1' }
  assert.throws(
    () => assertRouteAllowed(resolved, p('a', 'other'), 'subagent'),
    (error) => {
      assert.equal(error.code, 'SUBAGENT_MODEL_SCOPE_DENIED')
      assert.match(error.message, /subagent model scope/)
      assert.match(error.message, /a\/other/)
      assert.match(error.message, /a\/m, b\/n/)
      return true
    },
  )
})

check('a rejection carries the optional recovery hint', () => {
  const resolved = { routes: [p('a', 'm')], source: 'workspace', key: 'w1' }
  assert.throws(
    () => assertRouteAllowed(resolved, p('x', 'y'), 'subagent', '省略 provider/model 即用默认'),
    (error) => {
      assert.match(error.message, /工作区 w1/)
      assert.match(error.message, /省略 provider\/model 即用默认/)
      return true
    },
  )
  // An empty or missing hint leaves the message unchanged.
  assert.throws(
    () => assertRouteAllowed(resolved, p('x', 'y'), 'subagent', ''),
    (error) => !error.message.endsWith('。'),
  )
})

check('an unconfigured scope accepts every route', () => {
  assertRouteAllowed({ routes: undefined }, p('anything', 'at-all'), 'subagent')
})

check('a request without provider+model is left to the upstream tool', () => {
  const resolved = { routes: [p('a', 'm')] }
  assertRouteAllowed(resolved, {}, 'subagent')
  assertRouteAllowed(resolved, { provider: 'a' }, 'subagent')
  assertRouteAllowed(resolved, { reasoning_effort: 'max' }, 'subagent')
})

check('reasoning_effort alone never changes the decision', () => {
  const resolved = { routes: [p('a', 'm')] }
  assertRouteAllowed(resolved, { provider: 'a', model: 'm', reasoning_effort: 'max' }, 'subagent')
})

check('firstRoute returns the first configured route and nothing when unset', () => {
  assert.deepEqual(firstRoute({ routes: [p('a', 'm'), p('b', 'n')] }), p('a', 'm'))
  assert.equal(firstRoute({ routes: undefined }), undefined)
  assert.equal(firstRoute({ routes: [] }), undefined)
})

check('formatRoutes renders a stable list', () => {
  assert.equal(formatRoutes([p('a', 'm'), p('b', 'n')]), 'a/m, b/n')
})

check('readScopeSlot splits the two stored shapes', () => {
  assert.deepEqual(readScopeSlot([p('a', 'm')]), { routes: [p('a', 'm')], disabled: false })
  assert.deepEqual(readScopeSlot({ disabled: true }), { routes: [], disabled: true })
  assert.deepEqual(readScopeSlot({ disabled: false }), { routes: [], disabled: false })
  assert.deepEqual(readScopeSlot(undefined), { routes: [], disabled: false })
  assert.deepEqual(readScopeSlot([]), { routes: [], disabled: false })
  assert.deepEqual(readScopeSlot('nope'), { routes: [], disabled: false })
})

check('a disabled session outranks a workspace allow-list', () => {
  const resolved = resolveScopeRoutes(
    { sessions: { s1: { disabled: true } }, workspaces: { w1: [p('w', 'm')] } },
    { sessionId: 's1', workspaceId: 'w1' },
  )
  assert.deepEqual(resolved, { routes: [], source: 'session', key: 's1', disabled: true })
})

check('a session allow-list outranks a disabled workspace', () => {
  const resolved = resolveScopeRoutes(
    { sessions: { s1: [p('s', 'm')] }, workspaces: { w1: { disabled: true } } },
    { sessionId: 's1', workspaceId: 'w1' },
  )
  assert.deepEqual(resolved, { routes: [p('s', 'm')], source: 'session', key: 's1', disabled: false })
})

check('a disabled workspace applies when the session has no entry', () => {
  const resolved = resolveScopeRoutes(
    { sessions: {}, workspaces: { w1: { disabled: true } } },
    { sessionId: 's1', workspaceId: 'w1' },
  )
  assert.equal(resolved.disabled, true)
  assert.equal(resolved.source, 'workspace')
})

check('a disabled scope rejects even a request that names no route', () => {
  let threw
  try {
    assertRouteAllowed({ routes: [], source: 'workspace', key: 'w1', disabled: true }, {}, 'subagent')
  } catch (error) { threw = error }
  assert.equal(threw?.code, 'SUBAGENT_MODEL_SCOPE_DENIED')
  assert.match(threw.message, /工作区 w1/)
  assert.match(threw.message, /禁用/)
})

check('an enabled empty scope still accepts every route', () => {
  assertRouteAllowed({ routes: [], disabled: false }, p('a', 'm'), 'subagent')
})

check('disabledLabel names the deciding scope', () => {
  assert.match(disabledLabel({ source: 'session', key: 's1', disabled: true }), /会话 s1/)
  assert.match(disabledLabel({ source: 'workspace', key: 'w1', disabled: true }), /工作区 w1/)
})

console.log(`\n${passed} assertions passed`)
