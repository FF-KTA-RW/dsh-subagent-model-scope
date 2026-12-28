/**
 * dsh-subagent-model-scope — Host half.
 *
 * Purpose
 * -------
 * DSH records a Session's subagent model allow-list once, at `agent/created`,
 * and the projection that reads it only honours the *first* recorded event.
 * A Session that already exists therefore keeps the allow-list it was born
 * with, and the only way to change it is to start a new Session.
 *
 * This plugin adds a second, narrower gate that is evaluated per delegation
 * call, so an existing Session honours a per-Session / per-Workspace limit
 * immediately, with no Session log rewrite and no new Session.
 *
 * Mechanism
 * ---------
 * `ctx.tools.guard()` appends a monotonic denial to the calling scope; the
 * shared tool pipeline runs guards after `tools/pre-execute` policy and before
 * the tool body, and turns a returned string into an `Error: <reason>` tool
 * result. A guard registered on the root context covers every agent, and it
 * reads the live config on every call — that is what makes the limit apply to
 * Sessions that are already running.
 *
 * A guard can only deny. It never widens what upstream allows: upstream's own
 * `assertAllowedModelSelection` still runs inside the tool body, so the
 * effective set is `upstream allow-list ∩ scope config`.
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  assertRouteAllowed,
  formatRoutes,
  normalizeRoutes,
  readCell,
  readScopeSlot,
  resolveScopeRoutes,
} from './scope-policy.js'

import {
  defineTool,
  delegationDepthOf,
  parentModelSelection,
} from './inline-helpers.js'

import { createDelegationTool, createDiscoveryTool, installInAgent } from './takeover.js'
import { watchArchivedSessions } from './archive-sweep.js'

/**
 * Delegation entry points this plugin narrows.
 *
 * `workflow` spawns subagents through its script `agent()` hook, so it is a real
 * delegation entry point: narrowing only the two subagent tools would leave a
 * back door for a scope that is meant to be disabled.
 */
const DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow'])

/** Host entry ids this plugin reads or replaces. */
const UPSTREAM_SETTINGS_ENTRY = 'subagent-model-selection-settings'
const UPSTREAM_TOOL_ENTRY = 'tool-subagent'

/**
 * Module names the same rows declare.
 *
 * A profile can rename a row's `id`, and a preset composition can mount the
 * delegation tool under an id this plugin does not know, so every lookup falls
 * back to the module name before it gives up.
 */
const UPSTREAM_SETTINGS_MODULE = '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
const UPSTREAM_TOOL_MODULE = '@deepseek-ai/dsh-tool-subagent'

/** Spawn-tool defaults used when no row describes the delegation tool. */
const DEFAULT_TOOL_CONFIG = { provider: 'spawn', toolName: 'subagent' }


/**
 * Diagnostic log file.
 *
 * The Host writes no runtime log this plugin can reach, and the takeover's
 * decisions are invisible in tool output until it works, so failures need a
 * channel of their own. Every write is best-effort; a read-only profile simply
 * loses the diagnostics. `DSH_SUBAGENT_MODEL_SCOPE_LOG` repoints or (`off`)
 * silences the file.
 */
const DIAGNOSTIC_FILE = join(homedir(), '.dsh', 'subagent-model-scope.log')

/**
 * Where diagnostics go: the default file, an override path from
 * `DSH_SUBAGENT_MODEL_SCOPE_LOG`, or `undefined` for that value being `off`.
 * Resolved once at module evaluation.
 */
const DIAGNOSTIC_PATH =
  process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG === 'off'
    ? undefined
    : (process.env.DSH_SUBAGENT_MODEL_SCOPE_LOG ?? DIAGNOSTIC_FILE)

/**
 * Record one diagnostic line.
 * @param {string} line
 */
function diagnose(line) {
  if (DIAGNOSTIC_PATH === undefined) return
  try {
    appendFileSync(DIAGNOSTIC_PATH, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Diagnostics are never allowed to break the plugin.
  }
}

// A profile reload re-evaluates this module, so this line proves the reload path
// ran at all — `apply()` never being called would otherwise look identical to
// the watcher never firing.
diagnose('module evaluated')

let z
try {
  z = (await import('@deepseek-ai/schemastery')).default
} catch {
  // Unlike the tool helpers below, this one has no local copy: Schemastery
  // builds the Config schema, and only the Host's own instance can produce a
  // cell-backed `.volatile()` field the settings UI can write to. When it is
  // unreachable the plugin still guards and still takes the tools over; it just
  // exports no Config, so the settings page has nothing to edit.
  z = undefined
  diagnose('schemastery unavailable; the plugin exports no Config')
}

/**
 * Helpers the takeover needs.
 *
 * These are package functions, not services: `ctx.get('dsh-tools')` returns
 * nothing because Host service keys are bare (`tools`, `subagents`), so a bare
 * `import('@deepseek-ai/dsh-tools')` would be the only way to reach the real
 * `defineTool`.
 *
 * This plugin is installed as a `link:` dependency, which puts its real path
 * outside the profile directory. The Host only rewrites module resolution for
 * importers inside a layer it manages, so that import resolved or failed
 * depending on how the module entered the graph — the same code and the same
 * junction succeeded on one hot reload and failed on the next, silently
 * downgrading the plugin to guard-only. `inline-helpers.js` reproduces the three
 * functions instead; they were verified against the upstream implementations by
 * a throwaway comparison script kept outside this repository (schemas, validation
 * wording, concurrency classification, and depth arithmetic).
 */
const helpers = { defineTool, parentModelSelection, delegationDepthOf }

const RouteShape = z === undefined || typeof z.object !== 'function'
  ? undefined
  : z.object({
      provider: z.string().min(1).required(),
      model: z.string().min(1).required(),
    })

/**
 * The "disable delegation in this scope" marker.
 *
 * A plain empty list already means "this level is unconfigured", so the denial
 * needs its own shape. `z.const(true)` makes `{ disabled: false }` invalid, so a
 * half-written marker can never be mistaken for an allow-list.
 */
const DisableShape = z === undefined || typeof z.const !== 'function'
  ? undefined
  : z.object({ disabled: z.const(true).required() })

/** One configured scope: an allow-list, or the disable marker. */
const SlotShape = RouteShape === undefined || DisableShape === undefined || typeof z.union !== 'function'
  ? undefined
  : z.union([z.array(RouteShape), DisableShape])

export const Config = SlotShape === undefined || typeof z.dict !== 'function'
  ? undefined
  : z.object({
      /** `{ [workspaceId]: AllowedModelRoute[] | { disabled: true } }` */
      workspaces: z.dict(SlotShape).default({}).volatile(),
      /** `{ [sessionId]: AllowedModelRoute[] | { disabled: true } }` */
      sessions: z.dict(SlotShape).default({}).volatile(),
    })

export const name = 'subagent-model-scope'

/** The guard reads `ctx.tools` only; workspace lookup degrades when absent. */
export const inject = ['tools']

/**
 * Read the live settings.
 *
 * Volatile fields arrive as schemastery cells (`{ get() }`), but the same
 * fields arrive as plain values when a profile pins them in its patch file.
 *
 * There is deliberately no master switch: installing the plugin is what turns
 * it on. A leftover `enabled` key from an older profile patch is ignored.
 * @param {unknown} config
 * @returns {{ workspaces: unknown, sessions: unknown }}
 */
function readSettings(config) {
  return {
    workspaces: readCell(config?.workspaces, {}),
    sessions: readCell(config?.sessions, {}),
  }
}

/**
 * Canonical comparison form of a filesystem path.
 *
 * Session headers carry the `cwd` the Session was created with; Workspace
 * records carry the canonical `fs.realpath` chosen at creation. On Windows the
 * two differ in case and separators often enough that a raw `===` misses.
 * @param {string} path
 * @returns {string}
 */
function pathKey(path) {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Resolve the Workspace owning a Session.
 *
 * DSH 0.4 removed `Workspace.path`: a Workspace owns an environment's
 * directories, several Workspaces may share a directory and a Session follows
 * the Workspace that accounts its id in `Workspace.sessionIds`. DSH 0.3.x
 * already exposes that same field (then a cwd-checked candidate account), so
 * membership is tried first on both lines. Matching `workspace.path` against
 * the Session cwd stays as a fallback only when a Workspace still exposes that
 * old property; a 0.4 Workspace does not, so the fallback cannot pick the wrong
 * one of two shared-directory workspaces.
 *
 * A 0.4 subagent child is not itself in a Workspace's sessionIds; follow its
 * parentSession lineage to the first ancestor a Workspace accounts (upstream's
 * forkWorkspace uses sessionQuery.traceSession for the same rule). The guard is
 * synchronous, so the live SessionStore's get() supplies the ancestors.
 *
 * `workspaceRegistry.list()` is synchronous, which a guard requires: the whole
 * guard runs inside `checkGuards()` with no await point. The list is small and
 * re-read per call, so Workspace membership / path changes take effect at once.
 * @param {any} ctx
 * @param {string | undefined} sessionId the calling Session's id.
 * @param {string | undefined} cwd the Session cwd, for the 0.3 fallback.
 * @param {any} [session] the calling session object, when the caller already has it.
 * @returns {string | undefined}
 */
function workspaceIdFor(ctx, sessionId, cwd, session) {
  let registry
  try {
    registry = ctx.get('workspaceRegistry')
  } catch {
    return undefined
  }
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return undefined
  let list
  try {
    list = registry.list()
  } catch {
    return undefined
  }
  if (!Array.isArray(list)) return undefined

  const memberWorkspace = (id) => {
    if (typeof id !== 'string' || id === '') return undefined
    for (const workspace of list) {
      if (workspace === null || typeof workspace !== 'object') continue
      if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(id)) continue
      if (typeof workspace.id === 'string' && workspace.id !== '') return workspace.id
    }
    return undefined
  }

  if (typeof sessionId === 'string' && sessionId !== '') {
    const direct = memberWorkspace(sessionId)
    if (direct !== undefined) return direct

    // 0.4 subagent / side children (and deeper descendants) are not accounted to
    // a Workspace themselves. Follow parentSession to the first ancestor a
    // Workspace accounts; upstream's asynchronous forkWorkspace does the same.
    let sessions
    try { sessions = ctx.get('sessions') } catch { sessions = undefined }
    const lookup = (id) => {
      if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') return undefined
      try { return sessions.get(id) } catch { return undefined }
    }
    const visited = new Set([sessionId])
    // Callers already hold the Session; fall back to the live store when they do not.
    let current = session?.header?.id === sessionId ? session : lookup(sessionId)
    while (current !== undefined && current !== null) {
      const parentId = current.header?.parentSession
      if (typeof parentId !== 'string' || parentId === '' || visited.has(parentId)) break
      visited.add(parentId)
      const owner = memberWorkspace(parentId)
      if (owner !== undefined) return owner
      current = lookup(parentId)
    }
  }

  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  const target = pathKey(cwd)
  for (const workspace of list) {
    if (workspace === null || typeof workspace !== 'object') continue
    if (typeof workspace.path !== 'string' || workspace.path === '') continue
    if (pathKey(workspace.path) !== target) continue
    return typeof workspace.id === 'string' && workspace.id !== '' ? workspace.id : undefined
  }
  return undefined
}

/**
 * Locate one configurable Loader entry by row id, then by module name.
 *
 * Row ids belong to the profile document: a user may rename them, and a preset
 * composition mounts its own rows under ids this plugin cannot predict. The
 * module name is the part that stays stable across both, so it is the fallback.
 * @param {any} ctx
 * @param {string} id
 * @param {string} moduleName
 * @returns {any}
 */
function findConfigEntry(ctx, id, moduleName) {
  let entries
  try {
    entries = ctx.get('configEditor')?.entries?.()
  } catch {
    entries = undefined
  }
  if (!Array.isArray(entries)) return undefined
  const byId = entries.find(row => row?.options?.id === id)
  if (byId !== undefined) return byId
  return entries.find(row => row?.options?.name === moduleName)
}

/**
 * Read the live upstream settings.
 *
 * The ceiling comes from `subagent-model-selection-settings`, read through
 * `configEditor.entries()` so this plugin sees the same live Volatile cells the
 * service reads — not a snapshot cached at load time.
 *
 * `found` distinguishes the two ways a caller can see "nothing selected": the
 * settings row exists and model selection is switched off (`found: true,
 * enabled: false`), versus the row is not reachable at all (`found: false`, e.g. a
 * preset composition hides it). The first is a live decision; the second is
 * missing information and must never be read as "deny everything".
 * @param {any} ctx
 * @returns {{ found: boolean, enabled: boolean, routes: Array<{ provider: string, model: string }> }}
 */
export function readUpstreamSnapshot(ctx) {
  const entry = findConfigEntry(ctx, UPSTREAM_SETTINGS_ENTRY, UPSTREAM_SETTINGS_MODULE)
  if (entry === undefined) return { found: false, enabled: false, routes: [] }
  const config = entry.options?.config
  return {
    found: true,
    enabled: readCell(config?.enabled, false) === true,
    routes: normalizeRoutes(readCell(config?.allowedModels, [])),
  }
}

/**
 * Read the model-selection configuration of the upstream delegation tool, so the
 * replacement carries the same provider, presets and depth bound.
 *
 * The delegation tool usually lives in a preset composition, which is not a
 * Loader entry: this plugin therefore falls back to the spawn defaults rather
 * than dropping the takeover, and merges in whatever a matching row does expose.
 * @param {any} ctx
 * @returns {object}
 */
function readUpstreamToolConfig(ctx) {
  const entry = findConfigEntry(ctx, UPSTREAM_TOOL_ENTRY, UPSTREAM_TOOL_MODULE)
  const config = entry?.options?.config
  if (config === undefined || config === null || typeof config !== 'object') return { ...DEFAULT_TOOL_CONFIG }
  const plain = {}
  for (const [key, value] of Object.entries(config)) plain[key] = readCell(value, value)
  return { ...DEFAULT_TOOL_CONFIG, ...plain }
}

/**
 * Effective allow-list for one Agent.
 *
 * Outcomes:
 * - `undefined` — no scope is configured **and** the DSH settings row is not
 *   reachable. DSH 0.3.0 treats a missing policy as "explicit selection is
 *   limited to the parent route"; the takeover then likewise allows no
 *   other explicit route.
 * - `{ source: 'upstream' }` — no scope is configured, so the live DSH settings
 *   decide: their current allow-list, or `selectionEnabled: false` when model
 *   selection is switched off there. This is what makes "inherit" follow the
 *   settings page's live value.
 * - `{ disabled: true }` — the scope explicitly forbids delegation; the caller
 *   must refuse before any route check. This outranks the switch below.
 * - `{ selectionEnabled: false }` with a scope configured — the live DSH settings
 *   have model selection switched off, so the scope's own list cannot widen it
 *   back: only the parent route remains.
 * - otherwise the scope's own list, intersected with the live upstream ceiling.
 *   An empty `routes` means the scope is configured but nothing survives that
 *   intersection; `requestedAgentOptions` then rejects every explicit route and
 *   the child inherits the parent route.
 * @param {any} ctx
 * @param {any} config
 * @param {object} session
 * @param {string | undefined} cwd
 * @returns {{
 *   routes: Array<{ provider: string, model: string }>,
 *   source: string,
 *   key: string,
 *   disabled: boolean,
 *   selectionEnabled: boolean,
 * } | undefined}
 */
export function policyForScope(ctx, config, session, cwd) {
  const settings = readSettings(config)
  const sessionId = typeof session?.header?.id === 'string' ? session.header.id : undefined
  const resolved = resolveScopeRoutes(settings, {
    sessionId,
    workspaceId: workspaceIdFor(ctx, sessionId, cwd ?? session?.header?.cwd, session),
  })
  const upstream = readUpstreamSnapshot(ctx)

  if (resolved.routes === undefined) {
    // Nothing configured here: follow the settings page as it is right now.
    // With the row unreachable report "no opinion"; 0.3.0 upstream then allows
    // only the parent route (it no longer reads the old frozen Session event).
    if (!upstream.found) return undefined
    return {
      routes: upstream.enabled ? upstream.routes : [],
      source: 'upstream',
      key: UPSTREAM_SETTINGS_ENTRY,
      disabled: false,
      selectionEnabled: upstream.enabled,
    }
  }

  if (resolved.disabled) {
    return { routes: [], source: resolved.source, key: resolved.key, disabled: true, selectionEnabled: true }
  }

  // The DSH switch is global: a scope's own allow-list cannot override it. When
  // model selection is switched off there, the only route left is the parent's.
  if (upstream.found && !upstream.enabled) {
    return { routes: [], source: resolved.source, key: resolved.key, disabled: false, selectionEnabled: false }
  }

  const ceiling = new Set(upstream.routes.map(route => `${route.provider}\u0000${route.model}`))
  const routes = resolved.routes.filter(route => ceiling.has(`${route.provider}\u0000${route.model}`))
  return { routes, source: resolved.source, key: resolved.key, disabled: false, selectionEnabled: true }
}

/**
 * Register the scope guard.
 *
 * Fail-open on unexpected errors: a plugin bug must not be able to brick every
 * delegation in the profile. The narrowing decision itself never throws — a
 * rejected route is returned as the guard's denial reason.
 * @param {any} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  const warn = (message, error) => {
    diagnose(`WARN ${message}${error === undefined ? '' : ` :: ${String(error)}${error instanceof Error && typeof error.stack === 'string' ? `\n${error.stack}` : ''}`}`)
    try {
      ctx.logger?.warn?.(`[subagent-model-scope] ${message}`, error)
    } catch {
      // Logging must never be able to break the guard.
    }
  }

  diagnose(`apply() entered; helpers=${JSON.stringify({
    defineTool: typeof helpers.defineTool,
    parentModelSelection: typeof helpers.parentModelSelection,
    delegationDepthOf: typeof helpers.delegationDepthOf,
  })}`)

  mountArchiveSweep(ctx, config, warn)

  ctx.effect(() => ctx.tools.guard((exec) => {
    try {
      if (!DELEGATION_TOOLS.has(exec.name)) return undefined
      const agent = exec.agent
      if (agent === undefined) return undefined
      const header = agent.session?.header
      const settings = readSettings(config)
      const sessionId = typeof header?.id === 'string' ? header.id : undefined
      const resolved = resolveScopeRoutes(settings, {
        sessionId,
        workspaceId: workspaceIdFor(ctx, sessionId, header?.cwd, agent.session),
      })
      // The DSH switch is global and outranks every scope: with model selection
      // switched off there, no delegation may name a child route — including the
      // tools this plugin does not take over (`subagent_fork`, `workflow`).
      const upstream = readUpstreamSnapshot(ctx)
      if (upstream.found && !upstream.enabled) {
        const args = exec.arguments
        if (args?.provider !== undefined || args?.model !== undefined) {
          return {
            reason: `subagent model scope: ${exec.name} 不能在 DSH 关闭「子智能体 → 模型选择」时指定模型；`
              + '请移除 provider/model，使用父会话模型',
          }
        }
        return undefined
      }
      if (resolved.routes === undefined) return undefined
      try {
        assertRouteAllowed(resolved, exec.arguments, exec.name)
      } catch (error) {
        return { reason: error instanceof Error ? error.message : String(error) }
      }
      return undefined
    } catch (error) {
      warn('guard skipped after an unexpected error', error)
      return undefined
    }
  }), 'subagent-model-scope: guard')

  const takeover = (() => {
    try {
      return mountTakeover(ctx, config, warn)
    } catch (error) {
      warn('takeover installation failed', error)
      return 'off'
    }
  })()

  try {
    const settings = readSettings(config)
    const sessions = Object.keys(settings.sessions ?? {}).length
    const workspaces = Object.keys(settings.workspaces ?? {}).length
    // A disabled scope is a denial, not an allow-list; count it separately so the
    // mount log says how much of the profile is actually blocked.
    let disabled = 0
    for (const slot of [...Object.values(settings.sessions ?? {}), ...Object.values(settings.workspaces ?? {})]) {
      if (readScopeSlot(slot).disabled) disabled += 1
    }
    ctx.logger?.info?.(
      `[subagent-model-scope] mounted (`
      + `sessions=${sessions}, workspaces=${workspaces}, disabled=${disabled}, takeover=${takeover})`,
    )
  } catch (error) {
    warn('mounted without a readable config', error)
  }
}

/**
 * Keep the per-Session allow-list from outliving an archived Session.
 *
 * Archiving hides a Session from every grouping surface, so a stored allow-list
 * for it would stay armed with nothing on screen left to undo. The sweep runs on
 * `workspace/session-archived` and once more on the first `agent/created`, which
 * covers the archive paths that raise no event: `dsh-manage-session`'s bulk
 * history import rewrites the domain file directly, and a Session can be
 * archived while the Host is down.
 *
 * The reconciliation deliberately does not run at activation: a profile reload
 * activates plugins inside `hmr.runExclusive`, and `settings.mutate()` ends in a
 * nested `runExclusive`, which is rejected.
 * @param {any} ctx
 * @param {unknown} config
 * @param {(message: string, error?: unknown) => void} warn
 */
function mountArchiveSweep(ctx, config, warn) {
  const registry = (() => {
    try {
      return ctx.get('workspaceRegistry')
    } catch {
      return undefined
    }
  })()

  /**
   * The live archive set.
   *
   * `archivedSessionIds` is a **getter** on `WorkspaceRegistry`, not a method, so
   * it is read on every call rather than captured once: the array is rebuilt
   * whenever the domain state changes. A method shape is also accepted so a
   * future rename to `archivedSessionIds()` keeps working.
   * @returns {string[]}
   */
  const readArchived = () => {
    const value = registry?.archivedSessionIds
    if (typeof value === 'function') return value.call(registry)
    return Array.isArray(value) ? value : []
  }

  if (registry === undefined || (typeof registry.archivedSessionIds !== 'function' && !Array.isArray(registry.archivedSessionIds))) {
    // Without the archive set the sweep cannot tell which rows are stale; the
    // allow-list still works, it just survives archiving until the next start.
    diagnose(`archive sweep: workspaceRegistry.archivedSessionIds is unavailable; type=${typeof registry?.archivedSessionIds}`)
    return
  }
  try {
    const watcher = watchArchivedSessions(ctx, {
      ns: name,
      archivedSessionIds: readArchived,
      storedSessions: () => readSettings(config).sessions,
      report: warn,
      diagnose,
      delayMs: 0,
    })
    ctx.effect(() => watcher.dispose, 'subagent-model-scope: archive sweep')
    diagnose(`archive sweep: watching workspace/session-archived (archived=${readArchived().length})`)
  } catch (error) {
    warn('could not install the archive sweep', error)
  }
}

/**
 * Install the replacement delegation tools into every Agent scope.
 *
 * A Scope with no plugin-level allow-list follows 0.3.0 upstream's live Host
 * setting; the replacement only adds the per-workspace / per-session narrowing.
 * @param {any} ctx
 * @param {unknown} config
 * @param {(message: string, error?: unknown) => void} warn
 * @returns {string} a short status for the mount log.
 */
function mountTakeover(ctx, config, warn) {
  const upstreamConfig = readUpstreamToolConfig(ctx)
  diagnose(`takeover: upstreamConfig=${JSON.stringify(upstreamConfig)}`)

  // Installed plugin == active plugin: there is no master switch left to read,
  // so the scope lookup runs on every delegation.
  const policyFor = agent => policyForScope(ctx, config, agent.session, undefined)

  let delegation
  let discovery
  try {
    delegation = createDelegationTool(ctx, { config: upstreamConfig, policyFor, helpers, onDiagnostic: warn })
    discovery = createDiscoveryTool(ctx, { policyFor, helpers })
  } catch (error) {
    warn(`could not build the replacement tools: ${String(error)}`)
    return 'off'
  }

  const definitions = { delegation, discovery }
  const installed = new Map()

  /**
   * Install the replacements into one Agent scope, and remember its disposer.
   *
   * Every registration is bound to this plugin's effect rather than to the
   * Agent's own, so a profile reload disposes them before the new code installs
   * its own copies — otherwise the old registrations would survive inside the
   * Agent's fiber and the second install would fail on duplicate names.
   * @param {any} agent
   */
  const install = (agent) => {
    if (installed.has(agent)) return
    diagnose(`takeover: installing into agent ${String(agent?.name)}`)
    try {
      installed.set(agent, installInAgent(agent, definitions, {
        toolName: delegation.name,
        maxDepth: upstreamConfig.maxDepth,
        delegationDepthOf: helpers.delegationDepthOf,
        onDiagnostic: warn,
      }))
      diagnose(`takeover: installed into agent ${String(agent?.name)}`)
    } catch (error) {
      warn(`could not install the replacement tools in one agent scope: ${String(error)}`)
    }
  }

  ctx.effect(() => ctx.on('agent/created', ({ agent }) => { install(agent) }), 'subagent-model-scope: takeover')
  ctx.effect(() => () => {
    for (const dispose of installed.values()) {
      try {
        dispose()
      } catch {
        // A scope whose fiber is already gone needs no cleanup.
      }
    }
    installed.clear()
  }, 'subagent-model-scope: takeover teardown')

  let count = 0
  // `ctx.get()` rather than `ctx.agents`: this plugin declares only `tools` in
  // its inject list, and a property access for an undeclared service fails
  // before it can return a value.
  const agents = ctx.get?.('agents')
  const existing = typeof agents?.list === 'function' ? agents.list() : []
  diagnose(`takeover: found ${existing.length} existing agent(s)`)
  for (const agent of existing) {
    install(agent)
    count += 1
  }
  ctx.logger?.info?.(`[subagent-model-scope] takeover installed in ${count} existing agent scope(s)`)
  return 'on'
}

/**
 * Exposed for the client half and for tests: the routes currently pinned to one
 * scope. Not registered as a Host service — the settings page reads the same
 * Config document through `ctx.configForms`.
 * @param {unknown} config
 * @param {{ sessionId?: string, workspaceId?: string }} scope
 */
export function describeScope(config, scope) {
  const resolved = resolveScopeRoutes(readSettings(config), scope)
  return {
    source: resolved.source,
    key: resolved.key,
    routes: resolved.routes === undefined ? undefined : normalizeRoutes(resolved.routes),
    summary: resolved.routes === undefined ? undefined : formatRoutes(resolved.routes),
    disabled: resolved.disabled === true,
  }
}