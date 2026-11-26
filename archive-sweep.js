/**
 * Drop archived Sessions from the plugin's own configuration.
 *
 * Archiving is a Workspace-registry concern: the Session log, its Workspace slot
 * and every other plugin's data survive it (`unarchiveSession` restores the row
 * to its recorded position). This plugin's per-Session allow-list is the one
 * piece that would otherwise outlive the archive and stay armed invisibly — the
 * settings page stops listing the row, so nothing on screen could undo it.
 *
 * Two archive paths exist in practice and only one of them raises an event:
 *
 * 1. `workspaceRegistry.archiveSession()` ends with
 *    `ctx.parallel('workspace/session-archived', { sessionId })`, so a listener
 *    sees every UI-driven archive.
 * 2. `dsh-manage-session`'s bulk `session-history-archive` rewrites the domain
 *    file directly and asks for a restart without emitting anything. A listener
 *    cannot see it, so the same sweep also runs once at mount.
 *
 * The write itself goes through the Host `settings` service rather than
 * `configEditor.edit()`: `SettingsForms.write()` already knows how to project a
 * volatile-cell Config into a plain form (`volatileForm` + `projectForm`) and
 * how to merge the untouched ordinary fields back, which `configEditor.edit()`
 * does not do on its own.
 */

/**
 * One `unset` op is enough: `sessions` is a dict, so removing the key is exactly
 * "inherit the parent level".
 * @param {any} settings the Host `settings` service.
 * @param {string} ns profile entry id.
 * @param {string[]} sessionIds archived Sessions to forget.
 * @returns {Promise<void>}
 */
async function forgetSessions(settings, ns, sessionIds) {
  const ops = sessionIds.map(sessionId => ({ op: 'unset', path: ['sessions', sessionId] }))
  await settings.mutate(ns, ops)
}

/**
 * Sweep archived Sessions out of the stored config.
 *
 * Best effort by design: archiving must never fail because this plugin could not
 * tidy up. Every failure is reported through `report` and then swallowed.
 * @param {any} ctx
 * @param {object} options
 * @param {string} options.ns profile entry id.
 * @param {() => string[]} options.archivedSessionIds current archive set.
 * @param {() => any} options.storedSessions current `config.sessions` keys.
 * @param {(message: string, error?: unknown) => void} options.report
 * @param {(message: string) => void} [options.diagnose]
 * @returns {Promise<number>} how many keys were removed.
 */
export async function sweepArchivedSessions(ctx, options) {
  const { ns, archivedSessionIds, storedSessions, report, diagnose } = options
  let archived
  try {
    archived = archivedSessionIds()
  } catch (error) {
    report('could not read the archive set; skipped the config sweep', error)
    return 0
  }
  // The archive set is cheap and usually non-empty on this Host, but the stored
  // config is a live volatile cell: do not read it when there is nothing to drop.
  if (!Array.isArray(archived) || archived.length === 0) return 0
  let stored
  try {
    stored = storedSessions()
  } catch (error) {
    report('could not read the stored config; skipped the config sweep', error)
    return 0
  }
  if (stored === null || typeof stored !== 'object') return 0
  const archivedSet = new Set(archived)
  const stale = Object.keys(stored).filter(sessionId => archivedSet.has(sessionId))
  if (stale.length === 0) return 0

  const settings = ctx.get('settings')
  if (settings === undefined || typeof settings.mutate !== 'function') {
    report('the settings service is unavailable; archived Sessions keep their config')
    return 0
  }
  diagnose?.(`sweep: dropping config for ${stale.length} archived Session(s)`)
  try {
    await forgetSessions(settings, ns, stale)
    return stale.length
  } catch (error) {
    report('could not clear the config of archived Sessions', error)
    return 0
  }
}

/**
 * Wire the sweep to the archive event plus a one-shot reconciliation.
 *
 * `settings.mutate()` ends in `hmr.runExclusive()`, which rejects nesting, so a
 * sweep can only run from a turn that is genuinely outside an HMR transaction.
 * The archive event is one such turn. Plugin activation is not: a profile reload
 * activates plugins *inside* `runExclusive`, and `AsyncLocalStorage` propagates
 * that context into any timer scheduled from `apply()`, so a startup pass there
 * would fail with "HMR transactions cannot be nested".
 *
 * The reconciliation therefore waits for the first event in `reconcileOn` (by
 * default `agent/created` or `api-session/added`), which the runtime emits
 * during an ordinary turn. It covers the two archive paths that raise no event:
 * `dsh-manage-session`'s bulk history import rewrites the domain file directly,
 * and a Session can be archived while the Host is down.
 * @param {any} ctx
 * @param {object} options same shape as {@link sweepArchivedSessions} plus hooks.
 * @param {number} [options.delayMs] settle delay before a queued sweep runs.
 * @param {string | string[]} [options.reconcileOn] events that trigger the pass.
 * @returns {{ dispose: () => void, sweep: () => void }}
 */
export function watchArchivedSessions(ctx, options) {
  const { delayMs = 0, reconcileOn = ['agent/created', 'api-session/added'], ...rest } = options
  const timers = new Set()
  let disposed = false
  let reconciled = false
  const stops = []

  const sweep = () => {
    const run = () => {
      if (disposed) return
      void sweepArchivedSessions(ctx, rest).catch(() => {})
    }
    if (delayMs <= 0) { run(); return }
    const timer = setTimeout(() => { timers.delete(timer); run() }, delayMs)
    timers.add(timer)
  }

  stops.push(ctx.on('workspace/session-archived', () => { sweep() }))

  const triggers = reconcileOn === undefined ? [] : (Array.isArray(reconcileOn) ? reconcileOn : [reconcileOn])
  for (const event of triggers) {
    stops.push(ctx.on(event, () => {
      if (reconciled) return
      reconciled = true
      sweep()
    }))
  }

  const dispose = () => {
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const stop of stops) stop()
  }

  return { dispose, sweep }
}
