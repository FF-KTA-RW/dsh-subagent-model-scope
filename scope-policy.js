/**
 * Pure policy helpers for the subagent model scope plugin.
 *
 * Nothing here touches a Host service: every function takes plain JSON shapes
 * and returns plain JSON shapes, so the module can be imported and asserted by
 * a bare `node` process (see scope-policy.test.mjs).
 *
 * Vocabulary
 * - route          : `{ provider, model }`, the only address DSH has for an LLM.
 * - scope config   : the plugin Config sub-object for one level
 *                    (`sessions[sessionId]` or `workspaces[workspaceId]`),
 *                    which is an array of routes.
 * - effective set  : the routes a calling agent may delegate with, after
 *                    precedence. `undefined` means "no plugin-level limit".
 */

/** Separator used inside composite keys; never appears in provider/model ids. */
const KEY_SEPARATOR = '\u0000'

/**
 * Build the identity of one route.
 * @param {{ provider: string, model: string }} route
 * @returns {string}
 */
export function routeKey(route) {
  return `${route.provider}${KEY_SEPARATOR}${route.model}`
}

/**
 * Coerce one stored value into a route, or undefined when it is not usable.
 * @param {unknown} value
 * @returns {{ provider: string, model: string } | undefined}
 */
export function normalizeRoute(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Coerce one stored list into routes, dropping unusable entries and repeats.
 * Order is preserved so "first allowed route" stays stable across reads.
 * @param {unknown} value
 * @returns {{ provider: string, model: string }[]}
 */
export function normalizeRoutes(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const routes = []
  for (const item of value) {
    const route = normalizeRoute(item)
    if (route === undefined) continue
    const key = routeKey(route)
    if (seen.has(key)) continue
    seen.add(key)
    routes.push(route)
  }
  return routes
}

/**
 * Read a schemastery cell, a plain value, or fall back.
 *
 * Config fields declared `.volatile()` arrive as cells (`{ get() }`); the same
 * field can arrive as a plain value when a profile pins it in the patch.
 * @param {unknown} cell
 * @param {unknown} fallback
 * @returns {unknown}
 */
export function readCell(cell, fallback) {
  if (cell !== null && typeof cell === 'object' && typeof cell.get === 'function') {
    try {
      const value = cell.get()
      return value === undefined ? fallback : value
    } catch {
      return fallback
    }
  }
  return cell === undefined ? fallback : cell
}

/**
 * Split one stored scope slot into its two possible shapes.
 *
 * A slot is either a list of routes (a Scoped allow-list) or the disable marker
 * `{ disabled: true }`. Anything unusable degrades to "no routes, not
 * disabled", which is what an unconfigured level looks like.
 * @param {unknown} value
 * @returns {{ routes: { provider: string, model: string }[], disabled: boolean }}
 */
export function readScopeSlot(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && value.disabled === true) {
    return { routes: [], disabled: true }
  }
  return { routes: normalizeRoutes(value), disabled: false }
}

/**
 * Resolve the effective route set for one calling agent.
 *
 * Precedence is session over workspace over "no plugin limit". An empty or
 * unusable list means the level is unconfigured, not "deny everything": the
 * plugin narrows, it never speaks for the upstream allow-list. The disable
 * marker is the one explicit denial, and it takes part in the same precedence
 * (the more specific level wins).
 *
 * There is no plugin-level master switch: installing the plugin is what
 * activates it, so an older profile patch that still carries an `enabled` key
 * cannot silence the scopes.
 * @param {{ sessions?: unknown, workspaces?: unknown }} config
 * @param {{ sessionId?: string, workspaceId?: string }} scope
 * @returns {{
 *   routes: { provider: string, model: string }[] | undefined,
 *   source: 'session' | 'workspace' | undefined,
 *   key: string | undefined,
 *   disabled: boolean,
 * }}
 */
export function resolveScopeRoutes(config, scope) {
  const unset = { routes: undefined, source: undefined, key: undefined, disabled: false }
  if (config === undefined || config === null) return unset

  const sessions = config.sessions !== null && typeof config.sessions === 'object' ? config.sessions : {}
  const workspaces = config.workspaces !== null && typeof config.workspaces === 'object' ? config.workspaces : {}

  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : undefined
  if (sessionId !== undefined && Object.hasOwn(sessions, sessionId)) {
    const slot = readScopeSlot(sessions[sessionId])
    if (slot.disabled || slot.routes.length > 0) {
      return { routes: slot.routes, source: 'session', key: sessionId, disabled: slot.disabled }
    }
  }

  const workspaceId = typeof scope?.workspaceId === 'string' && scope.workspaceId !== '' ? scope.workspaceId : undefined
  if (workspaceId !== undefined && Object.hasOwn(workspaces, workspaceId)) {
    const slot = readScopeSlot(workspaces[workspaceId])
    if (slot.disabled || slot.routes.length > 0) {
      return { routes: slot.routes, source: 'workspace', key: workspaceId, disabled: slot.disabled }
    }
  }

  return unset
}

/** Human label for a resolved scope, used inside rejection messages. */
function scopeLabel(resolved) {
  if (resolved?.source === 'session') return `会话 ${resolved.key}`
  if (resolved?.source === 'workspace') return `工作区 ${resolved.key}`
  return '当前作用域'
}

/** Render a route list as `a/b, c/d`. */
export function formatRoutes(routes) {
  return routes.map(route => `${route.provider}/${route.model}`).join(', ')
}

/**
 * Explain a disabled scope, for the guard and the takeover layer alike.
 * @param {{ source?: string, key?: string }} resolved
 * @returns {string}
 */
export function disabledLabel(resolved) {
  return `该作用域的「子代理模型」设置为禁用，${scopeLabel(resolved)}不能发起任何委派`
}

/**
 * Reject an explicit delegation request that leaves the effective set.
 *
 * Only explicit `provider` + `model` pairs are checked: `reasoning_effort`
 * alone is not a routing decision, and a request without both ids is left for
 * the upstream tool to reject with its own wording. A disabled scope is the
 * exception: it rejects every delegation, including one that names no route.
 * @param {{ routes?: { provider: string, model: string }[], source?: string, key?: string, disabled?: boolean }} resolved
 * @param {{ provider?: unknown, model?: unknown }} request
 * @param {string} toolName
 * @returns {void}
 * @throws {Error} when the scope is disabled or the requested route is outside the effective set
 */
export function assertRouteAllowed(resolved, request, toolName, hint) {
  if (resolved?.disabled === true) {
    const error = new Error(
      `subagent model scope: ${toolName} 被拒绝：${disabledLabel(resolved)}`
      + (typeof hint === 'string' && hint !== '' ? `。${hint}` : ''),
    )
    error.code = 'SUBAGENT_MODEL_SCOPE_DENIED'
    throw error
  }
  const routes = resolved?.routes
  if (!Array.isArray(routes) || routes.length === 0) return
  const requested = normalizeRoute(request)
  if (requested === undefined) return
  const allowed = new Set(routes.map(routeKey))
  if (allowed.has(routeKey(requested))) return
  const error = new Error(
    `subagent model scope: ${toolName} 不能在${scopeLabel(resolved)}使用模型 `
    + `"${requested.provider}/${requested.model}"；该作用域允许的模型：${formatRoutes(routes)}`
    + (typeof hint === 'string' && hint !== '' ? `。${hint}` : ''),
  )
  error.code = 'SUBAGENT_MODEL_SCOPE_DENIED'
  throw error
}

/**
 * Pick the route a delegation should use when the caller did not choose one.
 * @param {{ routes?: { provider: string, model: string }[] }} resolved
 * @returns {{ provider: string, model: string } | undefined}
 */
export function firstRoute(resolved) {
  const routes = resolved?.routes
  if (!Array.isArray(routes) || routes.length === 0) return undefined
  return routes[0]
}
