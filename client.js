/**
 * dsh-subagent-model-scope — client half (plain JavaScript, no build step).
 *
 * One settings page (`settings.section`) that narrows the models a delegated
 * subagent may use, per workspace and per session. The upstream subagent
 * settings stay the upper bound: this page can only pick a subset of what
 * `subagent-model-selection-settings` already allows, never add to it.
 *
 * The Host half enforces the choice inside `tools.guard()`, so a change lands
 * on the next delegation of any live session — no restart, no new session.
 *
 * Every write goes through `configForms.get('subagent-model-scope')`, whose
 * namespace is this plugin's own `cordis.patch.yml` entry id.
 */

window.__ModuleLoader__.load({
  id: 'dsh-subagent-model-scope',
  factory: (require) => {
    const NS = 'subagent-model-scope'
    const ENTRY_ID = 'subagent-model-scope'
    /** Upstream namespace that owns the upper bound of selectable models. */
    const UPSTREAM_NS = 'subagent-model-selection-settings'

    const React = require('react')
    const E = React.createElement

    /**
     * One stylesheet owns the states inline styles cannot express.
     *
     * Chromium's user-agent sheet gives every `<button>` a `2px outset` border
     * and a `:focus` outline; the settings shell ships no global button reset, so
     * a row that only declared `border: 1px solid transparent` still painted a
     * box from the agent sheet. The rail therefore renders rows as
     * `<div role="button">` — an element with no user-agent chrome at all — and
     * this rule keeps a visible ring for keyboard users while leaving pointer
     * clicks clean.
     */
    const STYLE_ID = 'dsh-subagent-model-scope-style'
    const STYLE_CSS = [
      '.dsms-row:focus{outline:none}',
      '.dsms-row:focus-visible{outline:2px solid rgba(96,153,255,0.85);outline-offset:1px;border-radius:6px}',
      '.dsms-action:focus{outline:none}',
      '.dsms-action:focus-visible{outline:2px solid rgba(96,153,255,0.85);outline-offset:1px;border-radius:6px}',
      // Buttons rest transparent and tint on hover.
      //
      // `:hover` cannot be expressed in an inline style object, so the tint must
      // come from this sheet. The base fill, however, must stay inline: without
      // it the buttons fall back to Chromium's `ButtonFace`, which paints them
      // grey no matter what a low-specificity rule here says. The cascade makes
      // both work at once — a normal inline declaration outranks a normal
      // stylesheet rule, but an `!important` stylesheet declaration outranks a
      // normal inline one, so the hover rule still wins while the pointer is on
      // the button.
      '.dsms-action{transition:background 120ms ease}',
      '.dsms-action:hover:not(:disabled){background:rgba(128,128,128,0.18)!important}',
      '.dsms-action:disabled{opacity:0.55;cursor:default}',
      '.dsms-twisty:focus{outline:none}',
      '.dsms-twisty:focus-visible{outline:2px solid rgba(96,153,255,0.85);outline-offset:1px;border-radius:4px}',
      // Subagent model line: hangs under the composer card and inside the read-only box.
      '.dsms-model-badge{display:block;padding:0 2px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,0.95));font-size:11px;line-height:16px;white-space:normal;overflow-wrap:anywhere}',
      // The read-only composer this plugin takes over for one-shot children mirrors the
      // shipped frame closely enough that the page does not visibly change shape.
      '.dsms-readonly{box-sizing:border-box;display:flex;flex-direction:column;gap:4px;margin:8px 0 0;padding:12px 14px;border:1px solid rgba(128,128,128,0.35);border-radius:10px;background:rgba(128,128,128,0.06);color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}',
      '.dsms-readonly-title{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}',
    ].join('')

    function ensureStyle() {
      if (typeof document === 'undefined') return
      try {
        const existing = document.getElementById(STYLE_ID)
        if (existing !== null) {
          // The client bundle hot-reloads on edit, but this <style> element
          // belongs to `document.head` and outlives every module instance. Bailing
          // out when it merely exists would pin the first version's rules forever
          // — a CSS change would never reach the page. Keep it in sync instead.
          if (existing.textContent !== STYLE_CSS) existing.textContent = STYLE_CSS
          return
        }
        const element = document.createElement('style')
        element.id = STYLE_ID
        element.textContent = STYLE_CSS
        document.head.appendChild(element)
      } catch {
        // A host without a DOM simply keeps the inline styles.
      }
    }

    /** `${provider}\0${model}` — the Host keys routes the same way. */
    const routeKey = (route) => `${route.provider}\u0000${route.model}`

    const readCell = (cell, fallback) => {
      if (cell === undefined || cell === null) return fallback
      if (typeof cell.get === 'function') {
        try {
          const value = cell.get()
          return value === undefined ? fallback : value
        } catch {
          return fallback
        }
      }
      return cell
    }

    const normalizeRoutes = (value) => {
      if (!Array.isArray(value)) return []
      const seen = new Set()
      const routes = []
      for (const item of value) {
        if (item === null || typeof item !== 'object') continue
        const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
        const model = typeof item.model === 'string' ? item.model.trim() : ''
        if (provider === '' || model === '') continue
        const key = routeKey({ provider, model })
        if (seen.has(key)) continue
        seen.add(key)
        routes.push({ provider, model })
      }
      return routes
    }

    /**
     * One stored scope slot: an allow-list, or the disable marker.
     *
     * A local copy of the Host's `readScopeSlot` — this bundle has no access to
     * the Host module graph, and the two must agree on the wire shape stored in
     * the Config document. An empty list means "this level is unconfigured", so
     * the denial needs the separate `{ disabled: true }` shape.
     * @param {unknown} value
     * @returns {{ routes: { provider: string, model: string }[], disabled: boolean }}
     */
    const readScopeSlot = (value) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && value.disabled === true) {
        return { routes: [], disabled: true }
      }
      return { routes: normalizeRoutes(value), disabled: false }
    }

    /** The short status a rail row shows for one slot. */
    const badgeOf = (slot) => {
      if (slot.disabled) return '禁用'
      if (Array.isArray(slot.routes) && slot.routes.length > 0) return String(slot.routes.length)
      return '继承'
    }

    /**
     * Which layer wins for one session: a configured session slot (a list or the
     * disable marker) beats a configured workspace slot, and no slot at all means
     * "inherit the upstream subagent settings unchanged". Mirrors the Host's
     * `resolveScopeRoutes`.
     */
    const resolveLayer = (config, sessionId, workspaceId) => {
      const sessions = readCell(config?.sessions, {}) ?? {}
      const own = readScopeSlot(sessions[sessionId])
      if (own.disabled || own.routes.length > 0) return { source: 'session', ...own }
      if (workspaceId !== undefined) {
        const workspaces = readCell(config?.workspaces, {}) ?? {}
        const shared = readScopeSlot(workspaces[workspaceId])
        if (shared.disabled || shared.routes.length > 0) return { source: 'workspace', ...shared }
      }
      return { source: 'inherit', routes: [], disabled: false }
    }

    const samePath = (a, b) => {
      if (a === undefined || b === undefined || a === null || b === null) return false
      const left = String(a).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
      const right = String(b).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
      return left === right
    }

    /**
     * The Workspace a Session belongs to.
     *
     * DSH 0.4 owns membership by `WorkspaceView.sessionIds`; `path` is only this
     * Workspace's default environment main directory and may be shared by several
     * Workspaces. Do NOT path-match a 0.4 view: an unowned session created with a
     * cwd could equal a Workspace.path and would then appear to inherit a scope
     * the Host never applies. 0.4 views have defaultEnvironmentId; 0.3 views do
     * not, so only those old snapshots keep the path fallback.
     */
    const workspaceOfSession = (workspaces, session) => {
      if (session === undefined || session === null) return undefined
      const member = workspaces.find((workspace) =>
        Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(session.id))
      if (member !== undefined) return member
      return workspaces.find((workspace) =>
        workspace.defaultEnvironmentId === undefined
        && typeof workspace.path === 'string' && samePath(workspace.path, session.cwd))
    }

    // ---------------------------------------------------------------- styles

    const S = {
      root: {
        display: 'flex', gap: 16, height: '100%', minHeight: 420,
        alignItems: 'stretch', font: 'inherit', color: 'inherit',
      },
      rail: {
        width: 268, flex: '0 0 268px', overflowY: 'auto',
        display: 'flex', flexDirection: 'column', gap: 2,
        paddingRight: 8, borderRight: '1px solid rgba(128,128,128,0.25)',
      },
      railGroup: {
        margin: '12px 0 4px', fontSize: 11, letterSpacing: '0.08em',
        textTransform: 'uppercase', opacity: 0.55,
      },
      // No `border` and no user-agent chrome on a row. Chromium paints a
      // <button>'s default `2px outset` border — and, once clicked, a near-black
      // focus ring — whenever nothing neutralises it. The settings shell ships no
      // global button reset, so a row that only set `border: 1px solid
      // transparent` still inherited a black box from the user-agent sheet. The
      // active row is drawn with an inset shadow instead, and clicks are stopped
      // from focusing the row at all (see `keepFocusOffClick`).
      //
      // `boxSizing: border-box` is what keeps every row's trailing badge on the
      // same vertical line. With the default `content-box` sizing, `width: 100%`
      // sized only the content area, so the row's own horizontal padding was
      // added on top: a nested session row (`paddingLeft: 26`) overflowed the
      // rail by 34px and its badge was clipped at the edge. Under border-box the
      // row is exactly as wide as its container in both structures it is used
      // in — alone in the rail, and beside a chevron inside `rowHead`.
      row: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px',
        borderRadius: 6, cursor: 'pointer', border: 'none',
        appearance: 'none', WebkitAppearance: 'none',
        background: 'transparent', color: 'inherit', textAlign: 'left',
        font: 'inherit', width: '100%', boxSizing: 'border-box', minWidth: 0,
      },
      rowActive: {
        background: 'rgba(128,128,128,0.16)',
        boxShadow: 'inset 0 0 0 1px rgba(128,128,128,0.35)',
      },
      rowTitle: {
        flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      badge: {
        fontSize: 10, padding: '1px 6px', borderRadius: 999,
        background: 'rgba(128,128,128,0.22)', flex: '0 0 auto',
      },
      badgeOff: {
        fontSize: 10, padding: '1px 6px', borderRadius: 999,
        background: 'rgba(224,96,96,0.24)', flex: '0 0 auto',
      },
      /** The expand chevron at the left of a workspace row. */
      twisty: {
        flex: '0 0 auto', width: 14, textAlign: 'center', cursor: 'pointer',
        opacity: 0.7, fontSize: 10, lineHeight: 1, userSelect: 'none',
      },
      /** A session row nested under its workspace. */
      rowNested: {
        paddingLeft: 26,
      },
      /**
       * The flex shell around a row that has something in the left gutter —
       * a chevron on a workspace, an empty spacer on the default row. Sharing it
       * is what keeps every badge in the rail on one vertical line.
       */
      rowHead: {
        display: 'flex', alignItems: 'center', gap: 2, paddingLeft: 2,
      },
      /**
       * A row placed inside `rowHead`. The shell is a *row*-direction flex box,
       * so growing is correct here — `S.row`'s `width: 100%` would instead claim
       * the shell's full width on top of the chevron and overflow by 16px.
       */
      rowInHead: {
        width: 'auto', flex: '1 1 auto',
      },
      body: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 },
      header: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
      headerTitle: { fontSize: 15, fontWeight: 600, margin: 0 },
      hint: { fontSize: 12, opacity: 0.66, lineHeight: 1.55, margin: 0 },
      providers: { display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', flex: '1 1 auto' },
      provider: { display: 'flex', flexDirection: 'column', gap: 4 },
      providerName: { fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', opacity: 0.55 },
      model: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' },
      modelName: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      modelId: { opacity: 0.6, fontSize: 11, fontFamily: 'monospace', flex: '0 0 auto' },
      actions: { display: 'flex', alignItems: 'center', gap: 8, paddingTop: 4, flexWrap: 'wrap' },
      // The fill is inline on purpose — see the `dsms-action` note in
      // `STYLE_CSS`. Omitting it lets Chromium's `ButtonFace` grey through.
      button: {
        padding: '5px 12px', borderRadius: 6, cursor: 'pointer', font: 'inherit', fontSize: 13,
        border: '1px solid rgba(128,128,128,0.4)', color: 'inherit',
        background: 'transparent',
      },
      status: { fontSize: 12, opacity: 0.7, marginLeft: 'auto' },
      empty: { fontSize: 13, opacity: 0.6, padding: '16px 0' },
    }

    // ---------------------------------------------------------------- hooks

    /** Re-render whenever a `{ getSnapshot, subscribe }` source changes. */
    function useSource(source, fallback) {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        if (source === undefined || typeof source.subscribe !== 'function') return undefined
        return source.subscribe(() => { bump((n) => n + 1) })
      }, [source])
      if (source === undefined || typeof source.getSnapshot !== 'function') return fallback
      try {
        return source.getSnapshot() ?? fallback
      } catch {
        return fallback
      }
    }

    /** Re-render whenever a ConfigForm republishes a snapshot. */
    function useForm(form) {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        if (form === undefined) return undefined
        return form.subscribe(() => { bump((n) => n + 1) })
      }, [form])
      if (form === undefined) return undefined
      try {
        return form.getSnapshot()
      } catch {
        return undefined
      }
    }

    // `archivedSessionIds` belongs to the Workspace snapshot shape, so the
    // placeholder carries it too and the archived filter never reads `undefined`.
    const EMPTY_WORKSPACES = { items: [], archivedSessionIds: [], state: 'loading' }
    const EMPTY_SESSIONS = { ids: [], byId: {} }

    /** Synthetic group for root sessions whose cwd matches no workspace. */
    const UNGROUPED = '__ungrouped__'

    /** Human-readable reason from a RemoteResult failure envelope. */
    const describeFailure = (failure) => {
      if (failure === undefined || failure === null) return '未知原因'
      const code = typeof failure.code === 'string' ? failure.code : undefined
      const message = typeof failure.message === 'string' ? failure.message : undefined
      if (code !== undefined && message !== undefined) return `${message}（${code}）`
      return message ?? code ?? '未知原因'
    }

    // ------------------------------------------------------------- component

    function ModelScopeSection(props) {
      const form = props.getForm()
      const upstreamForm = props.getUpstreamForm()
      const sessionsSource = props.getSessionsSource()
      const workspacesSource = props.getWorkspacesSource()
      const loadCatalog = props.loadCatalog

      const formSnapshot = useForm(form)
      const upstreamSnapshot = useForm(upstreamForm)
      const sessionList = useSource(sessionsSource, EMPTY_SESSIONS)
      const workspaceList = useSource(workspacesSource, EMPTY_WORKSPACES)

      const config = formSnapshot?.value ?? {}
      const upstream = upstreamSnapshot?.value ?? {}
      const upstreamRoutes = React.useMemo(
        () => normalizeRoutes(readCell(upstream.allowedModels, [])),
        [upstreamSnapshot],
      )
      const upstreamEnabled = readCell(upstream.enabled, false)

      const [catalog, setCatalog] = React.useState(undefined)
      const [catalogError, setCatalogError] = React.useState(undefined)
      React.useEffect(() => {
        let live = true
        let timer
        let attempts = 0
        // The models service's `catalog()` answers with a RemoteResult envelope,
        // not a bare catalog: a transport or provider failure arrives as
        // `{ ok: false, error }` instead of a rejection.
        const settle = (response) => {
          if (!live) return
          if (response === undefined) {
            // The Remote gateway mounts its namespace services asynchronously;
            // a miss here means "not yet", not "broken". Retry briefly.
            attempts += 1
            if (attempts < 20) {
              setCatalogError('模型目录服务尚未就绪，正在重试…')
              timer = setTimeout(() => { if (live) void run() }, 500)
              return
            }
            setCatalog({ groups: [] })
            setCatalogError('模型目录服务不可用（models 服务未挂载）')
            return
          }
          if (response.ok === true) {
            setCatalog(response.value ?? { groups: [] })
            setCatalogError(undefined)
            return
          }
          setCatalog(undefined)
          setCatalogError(describeFailure(response.error))
        }
        const run = () => {
          try {
            return Promise.resolve(loadCatalog()).then(settle, (error) => {
              if (!live) return
              setCatalog(undefined)
              setCatalogError(error?.message ?? String(error))
            })
          } catch (error) {
            setCatalogError(error?.message ?? String(error))
            return undefined
          }
        }
        void run()
        return () => { live = false; if (timer !== undefined) clearTimeout(timer) }
      }, [])

      const workspaces = Array.isArray(workspaceList?.items) ? workspaceList.items : []
      const sessionIds = Array.isArray(sessionList?.ids) ? sessionList.ids : []
      const sessionById = sessionList?.byId ?? {}

      /**
       * Sessions this page can configure: root sessions that already carry history.
       *
       * A subagent child inherits its parent's choice, so it is not configurable on
       * its own. A blank Session — created but never prompted — is skipped too: the
       * Host marks it `blank`, and the Workspace sidebar shows only the selected one
       * (`dsh-client-ui-workspace/src/client/tree.ts` sessionVisible). A blank row
       * would otherwise appear here under the workspace's own name, because
       * `displayTitleOf` falls back to the cwd basename when a Session has no title.
       * Filtering here is what the Host intends: `SessionSummary.blank` documents
       * that filtering stays with the consumer.
       *
       * An archived Session is skipped for the same reason the sidebar hides it: it
       * is out of the working set. The archive set travels on the Workspace snapshot
       * (`ClientWorkspaceModel.buildSnapshot()` returns `archivedSessionIds`), so no
       * extra RPC is needed. Rows whose own config outlived an archive stay dropped
       * until the Host-side sweep removes that config.
       */
      const archivedSessionIds = workspaceList?.archivedSessionIds
      const rootSessions = React.useMemo(() => {
        const archived = new Set(Array.isArray(archivedSessionIds) ? archivedSessionIds : [])
        const rows = []
        for (const id of sessionIds) {
          const summary = sessionById[id]
          if (summary === undefined) continue
          if (summary.origin === 'subagent' || summary.parentId !== undefined) continue
          if (summary.blank === true) continue
          if (archived.has(id)) continue
          rows.push(summary)
        }
        rows.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        return rows
      }, [sessionIds, sessionById, archivedSessionIds])

      const [selection, setSelection] = React.useState({ kind: 'default', id: undefined })
      const [draft, setDraft] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)
      /** Workspace ids (and `UNGROUPED`) whose sessions are shown. */
      const [expanded, setExpanded] = React.useState(() => new Set())

      const toggleExpanded = (id) => {
        setExpanded((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      /**
       * Root sessions grouped under the Workspace that accounts their id (0.4's
       * `sessionIds`; 0.3's cwd path remains the fallback inside workspaceOfSession).
       *
       * Sessions owned by no Workspace go to `UNGROUPED`, which is only rendered
       * when it holds something: those sessions are configurable too, so dropping
       * them would silently remove them from this page.
       */
      const sessionsByWorkspace = React.useMemo(() => {
        const map = new Map()
        for (const workspace of workspaces) map.set(workspace.workspaceId, [])
        const ungrouped = []
        for (const session of rootSessions) {
          const owner = workspaceOfSession(workspaces, session)
          if (owner === undefined) ungrouped.push(session)
          else map.get(owner.workspaceId).push(session)
        }
        map.set(UNGROUPED, ungrouped)
        return map
      }, [workspaces, rootSessions])

      const selectedSession = selection.kind === 'session' ? sessionById[selection.id] : undefined
      const selectedWorkspace = selection.kind === 'workspace'
        ? workspaces.find((workspace) => workspace.workspaceId === selection.id)
        : undefined

      /** The slot the selected scope stores, if any. */
      const configured = React.useMemo(() => {
        if (selection.kind === 'session') return readScopeSlot((readCell(config.sessions, {}) ?? {})[selection.id])
        if (selection.kind === 'workspace') return readScopeSlot((readCell(config.workspaces, {}) ?? {})[selection.id])
        return { routes: [], disabled: false }
      }, [config, selection])

      const configuredDisabled = configured.disabled === true

      // Reset the draft whenever the selection or the stored value changes.
      const configuredKey = configured.routes.map(routeKey).join('|')
      React.useEffect(() => {
        setDraft(selection.kind === 'default' ? undefined : new Set(configured.routes.map(routeKey)))
        setNotice(undefined)
      }, [selection.kind, selection.id, configuredKey, configuredDisabled])

      const draftKeys = draft ?? new Set()

      const toggleModel = (route) => {
        if (selection.kind === 'default') return
        const key = routeKey(route)
        const next = new Set(draftKeys)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        setDraft(next)
      }

      const upsteamCoversRoute = (route) => upstreamRoutes.some((entry) => routeKey(entry) === routeKey(route))

      const writeOps = (ops) => {
        if (form === undefined) {
          setNotice('配置服务尚未就绪，请稍后重试。')
          return
        }
        setBusy(true)
        setNotice(undefined)
        Promise.resolve(form.mutate(ops)).then(
          (accepted) => {
            setBusy(false)
            setNotice(accepted ? '已保存，下一次委派即生效。' : '保存被 Host 拒绝，请刷新后重试。')
          },
          (error) => {
            setBusy(false)
            setNotice(`保存失败：${error?.message ?? String(error)}`)
          },
        )
      }

      /** `['sessions', id]` or `['workspaces', id]` for the selected scope. */
      const selectionPath = () => (selection.kind === 'default'
        ? undefined
        : [selection.kind === 'session' ? 'sessions' : 'workspaces', selection.id])

      const save = () => {
        const path = selectionPath()
        if (path === undefined) return
        const routes = upstreamRoutes.filter((route) => draftKeys.has(routeKey(route)))
        writeOps([{ op: 'set', path, value: routes }])
      }

      /**
       * Drop this level's entry, so the scope falls back to its parent.
       *
       * "No entry" and "an entry that allows nothing usable" must stay distinct:
       * the first inherits the workspace (or the upstream ceiling), the second
       * would be read as a configured-but-empty list. That is why clearing and
       * disabling are two buttons instead of one.
       */
      const inheritLevel = () => {
        const path = selectionPath()
        if (path === undefined) return
        writeOps([{ op: 'unset', path }])
      }

      /** Replace this level's entry with the explicit denial marker. */
      const disableLevel = () => {
        const path = selectionPath()
        if (path === undefined) return
        writeOps([{ op: 'set', path, value: { disabled: true } }])
      }

      // Provider display names from the live catalog, keyed by provider id.
      const providerNames = React.useMemo(() => {
        const names = new Map()
        const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
        for (const group of groups) {
          if (group?.id !== undefined) names.set(group.id, group.name ?? group.id)
        }
        return names
      }, [catalog])

      /**
       * Model display names from the same catalog, keyed `provider\0model`.
       *
       * Model ids carry their own slashes (`google/gemini-3.8-flash`), which is
       * exactly why the picker must show the readable name rather than the id.
       */
      const modelNames = React.useMemo(() => {
        const names = new Map()
        const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
        for (const group of groups) {
          if (group?.id === undefined) continue
          for (const model of Array.isArray(group.models) ? group.models : []) {
            if (model?.id === undefined) continue
            names.set(`${group.id}\u0000${model.id}`, model.name ?? model.id)
          }
        }
        return names
      }, [catalog])

      /** Readable name, with the id as a last resort when the catalog is silent. */
      const modelDisplayName = (route) => modelNames.get(`${route.provider}\u0000${route.model}`) ?? route.model

      const byProvider = React.useMemo(() => {
        const map = new Map()
        for (const route of upstreamRoutes) {
          const list = map.get(route.provider) ?? []
          list.push(route)
          map.set(route.provider, list)
        }
        return [...map.entries()]
      }, [upstreamRoutes])

      const selectionTitle = selection.kind === 'session'
        ? (selectedSession?.displayTitle ?? selectedSession?.title ?? selection.id)
        : selection.kind === 'workspace'
          ? (selectedWorkspace?.title ?? selectedWorkspace?.path ?? selection.id)
          : '默认（继承子智能体设置）'

      /**
       * What actually decides for the selected scope right now.
       *
       * For a session this reports the winning layer (session, then its
       * workspace). For a workspace it reports the workspace slot itself, so an
       * inherited or disabled state is never hidden behind a stale row.
       */
      const effective = selection.kind === 'session'
        ? resolveLayer(
          config,
          selection.id,
          selectedSession === undefined
            ? undefined
            : workspaceOfSession(workspaces, selectedSession)?.workspaceId,
        )
        : selection.kind === 'workspace'
          ? resolveLayer(config, undefined, selection.id)
          : undefined

      /**
       * One short label for the layer that decides the selected scope.
       *
       * `resolveLayer` only reports `source: 'session' | 'workspace' | 'inherit'`,
       * and each selection kind can only see a subset of those: a workspace
       * selection resolves against the workspace slot alone, while a session
       * selection may land on its own slot, its workspace's, or neither. Model
       * names are deliberately absent — the list below already shows them, and
       * repeating them here made the line unreadable.
       */
      const sourceLabel = (resolved, kind) => {
        if (resolved === undefined) return undefined
        if (resolved.disabled) {
          return resolved.source === 'session' ? '本会话已禁用委派' : '本工作区已禁用委派'
        }
        if (kind === 'workspace') {
          return resolved.source === 'workspace' ? '当前工作区配置' : '继承子智能体配置'
        }
        if (resolved.source === 'session') return '当前会话配置'
        return '继承工作区配置'
      }

      // ------------------------------------------------------------ render

      // Chromium gives a clicked <button> a black 1px focus ring, and the mouse
      // path can leave that ring painted on rows that no longer hold focus, so
      // the rail accumulates several "stuck" boxes. Suppressing the mouse-down
      // default keeps pointer clicks from focusing a row at all; keyboard focus
      // still lands, and the `focus-visible` rule below gives it a ring in the
      // shell's own focus colour instead of the pure-black user-agent one.
      const keepFocusOffClick = (event) => { event.preventDefault() }

      // Rows are `<div role="button">`, not `<button>`: the user-agent button
      // chrome is exactly what painted the boxes (see the `row` style comment).
      // The role keeps them announced as buttons, and this handler restores the
      // Enter/Space activation a native button would have supplied.
      const activateOnKey = (activate) => (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        activate()
      }

      /** A session row, always rendered under its workspace. */
      const renderSessionRow = (session) => {
        const slot = readScopeSlot((readCell(config.sessions, {}) ?? {})[session.id])
        return E('div', {
          key: `ss:${session.id}`,
          role: 'button',
          tabIndex: 0,
          className: 'dsms-row',
          title: session.cwd ?? session.id,
          style: {
            ...S.row,
            ...S.rowNested,
            ...(selection.kind === 'session' && selection.id === session.id ? S.rowActive : {}),
          },
          onMouseDown: keepFocusOffClick,
          onClick: () => setSelection({ kind: 'session', id: session.id }),
          onKeyDown: activateOnKey(() => setSelection({ kind: 'session', id: session.id })),
        },
        E('span', { style: S.rowTitle }, session.displayTitle ?? session.title ?? session.id),
        E('span', { style: slot.disabled ? S.badgeOff : S.badge }, badgeOf(slot)))
      }

      /**
       * One workspace node with its chevron and, when expanded, its sessions.
       *
       * The chevron is a sibling of the row body rather than a child of it: the
       * row body selects the workspace, and an embedded button would need
       * `stopPropagation` on every event to keep the two actions apart.
       */
      const renderWorkspaceNode = ({ key, title, path, id, sessions, selectable }) => {
        const slot = selectable
          ? readScopeSlot((readCell(config.workspaces, {}) ?? {})[id])
          : { routes: [], disabled: false }
        const isOpen = expanded.has(id)
        const isActive = selectable && selection.kind === 'workspace' && selection.id === id
        const row = E('div', {
          key: `ws:${key}`,
          role: 'button',
          tabIndex: 0,
          className: 'dsms-row',
          title: path,
          style: { ...S.row, ...S.rowInHead, ...(isActive ? S.rowActive : {}) },
          onMouseDown: keepFocusOffClick,
          onClick: selectable ? () => setSelection({ kind: 'workspace', id }) : undefined,
          onKeyDown: selectable ? activateOnKey(() => setSelection({ kind: 'workspace', id })) : undefined,
        },
        E('span', { style: S.rowTitle }, title),
        E('span', { style: slot.disabled ? S.badgeOff : S.badge }, badgeOf(slot)))

        const twisty = E('span', {
          key: `tw:${key}`,
          role: 'button',
          tabIndex: 0,
          className: 'dsms-twisty',
          'aria-expanded': isOpen,
          'aria-label': isOpen ? '收起会话' : '展开会话',
          style: S.twisty,
          onMouseDown: keepFocusOffClick,
          onClick: (event) => {
            event.stopPropagation()
            toggleExpanded(id)
          },
          onKeyDown: activateOnKey(() => toggleExpanded(id)),
        }, isOpen ? '▾' : '▸')

        // The chevron sits inside the row box but outside the clickable title, so
        // wrap both in the shared header shell that carries the row styling.
        const head = E('div', { key: `hd:${key}`, style: S.rowHead },
          twisty,
          row)

        if (!isOpen) return [head]
        if (sessions.length === 0) {
          return [head, E('div', { key: `none:${key}`, style: { ...S.empty, paddingLeft: 26, fontSize: 12 } }, '暂无会话')]
        }
        return [head, ...sessions.map((session) => renderSessionRow(session))]
      }

      const railRows = []
      railRows.push(E('div', { key: 'g0', style: S.railGroup }, '默认'))
      // The default row shares the workspace header's geometry — a 16px gutter
      // reserved by an inert chevron, then the row — so the three kinds of badge
      // (default / workspace / session) line up in one column.
      railRows.push(E('div', { key: 'default', style: S.rowHead },
        E('span', { key: 'tw0', style: S.twisty }, ''),
        E('div', {
          role: 'button',
          tabIndex: 0,
          className: 'dsms-row',
          style: { ...S.row, ...S.rowInHead, ...(selection.kind === 'default' ? S.rowActive : {}) },
          onMouseDown: keepFocusOffClick,
          onClick: () => setSelection({ kind: 'default', id: undefined }),
          onKeyDown: activateOnKey(() => setSelection({ kind: 'default', id: undefined })),
        },
        E('span', { style: S.rowTitle }, '继承子智能体设置'),
        E('span', { style: S.badge }, upstreamEnabled ? `${upstreamRoutes.length}` : '关'))))

      railRows.push(E('div', { key: 'g1', style: S.railGroup }, `工作区（${workspaces.length}）`))
      if (workspaces.length === 0) {
        railRows.push(E('div', { key: 'nows', style: S.empty }, '暂无工作区'))
      }
      for (const workspace of workspaces) {
        railRows.push(...renderWorkspaceNode({
          key: workspace.workspaceId,
          title: workspace.title ?? workspace.path,
          path: workspace.path,
          id: workspace.workspaceId,
          sessions: sessionsByWorkspace.get(workspace.workspaceId) ?? [],
          selectable: true,
        }))
      }

      const ungrouped = sessionsByWorkspace.get(UNGROUPED) ?? []
      if (ungrouped.length > 0) {
        railRows.push(...renderWorkspaceNode({
          key: UNGROUPED,
          title: `未归入工作区（${ungrouped.length}）`,
          path: '这些会话的 cwd 不匹配任何已登记工作区',
          id: UNGROUPED,
          sessions: ungrouped,
          selectable: false,
        }))
      }

      const bodyChildren = []
      // The directory belongs to the workspace only: a session row already
      // carries its cwd in the row tooltip, and repeating it here pushed the
      // title out of shape.
      bodyChildren.push(E('div', { key: 'header', style: S.header },
        E('h3', { style: S.headerTitle }, selectionTitle),
        selection.kind === 'workspace' && selectedWorkspace?.path !== undefined
          ? E('span', { style: S.hint }, selectedWorkspace.path)
          : null))

      if (upstreamEnabled === false) {
        bodyChildren.push(E('p', { key: 'upoff', style: S.hint },
          '子智能体设置里的“可选模型”当前是关闭的，只有子代理的父会话模型可用。请先在“插件 → 子智能体 → 模型选择”里启用并至少配置一个模型，本页才能在它的范围内收窄。'))
      } else if (upstreamRoutes.length === 0) {
        bodyChildren.push(E('p', { key: 'upempty', style: S.hint },
          '子智能体设置里还没有配置任何可选模型，因此这里没有可选的候选集。'))
      }

      if (selection.kind === 'default') {
        bodyChildren.push(E('p', { key: 'defnote', style: S.hint },
          '继承“插件 → 子智能体”页的设置，为本插件允许配置模型的最大范围。'))
        const list = byProvider.length === 0
          ? [E('div', { key: 'none', style: S.empty }, '（无）')]
          : byProvider.map(([provider, routes]) => E('div', { key: `p:${provider}`, style: S.provider },
            E('div', { style: S.providerName }, providerNames.get(provider) ?? provider),
            ...routes.map((route) => E('div', {
              key: routeKey(route),
              style: S.model,
              title: `${route.provider}/${route.model}`,
            },
            E('span', { style: S.modelName }, modelDisplayName(route))))))
        bodyChildren.push(E('div', { key: 'defmodels', style: S.providers }, ...list))
      } else {
        const providers = byProvider.length === 0
          ? [E('div', { key: 'none', style: S.empty }, '（无可选模型）')]
          : byProvider.map(([provider, routes]) => E('div', { key: `p:${provider}`, style: S.provider },
            E('div', { style: S.providerName }, providerNames.get(provider) ?? provider),
            ...routes.map((route) => {
              const checked = !configuredDisabled && draftKeys.has(routeKey(route))
              const covered = upsteamCoversRoute(route)
              return E('label', { key: routeKey(route), style: S.model, title: `${route.provider}/${route.model}` },
                E('input', {
                  type: 'checkbox',
                  checked,
                  disabled: busy || configuredDisabled || !covered,
                  onChange: () => toggleModel(route),
                }),
                E('span', { style: S.modelName }, modelDisplayName(route)),
                covered ? null : E('span', { style: S.modelId }, '不在上游目录'))
            })))

        if (configuredDisabled) {
          bodyChildren.push(E('p', { key: 'offnote', style: { ...S.hint, opacity: 0.9 } },
            selection.kind === 'session'
              ? '当前会话已禁用子代理委派，subagent、subagent_fork、workflow均会拒绝，可点击「解除禁用」启用。'
              : '本工作区已禁用子代理委派，subagent、subagent_fork、workflow均会拒绝，可点击「解除禁用」启用。'))
        } else {
          bodyChildren.push(E('p', { key: 'picknote', style: S.hint },
            selection.kind === 'session'
              ? '当前会话允许子代理使用的模型配置。全不勾选代表继承工作区配置，若勾选则仅允许使用已勾选的模型，点击「禁用」可以禁用所有模型。'
              : '本工作区内允许子代理使用的模型配置。全不勾选代表继承“插件 → 子智能体”页配置，若勾选则仅允许使用已勾选的模型，点击「禁用」可以禁用所有模型。'))
        }

        if (effective !== undefined) {
          bodyChildren.push(E('p', { key: 'eff', style: S.hint }, `当前生效来源：${sourceLabel(effective, selection.kind)}`))
        }

        bodyChildren.push(E('div', { key: 'models', style: S.providers }, ...providers))
        // A disabled scope's escape hatch is a single button: the checked list is
        // empty there, so "save" means "clear the marker", and a separate
        // "inherit" button would do the same thing under a second name.
        bodyChildren.push(E('div', { key: 'actions', style: S.actions },
          E('button', { type: 'button', className: 'dsms-action', style: S.button, disabled: busy, onClick: save },
            configuredDisabled ? '解除禁用' : '保存'),
          configuredDisabled
            ? null
            : E('button', { type: 'button', className: 'dsms-action', style: S.button, disabled: busy, onClick: inheritLevel }, '继承'),
          E('button', { type: 'button', className: 'dsms-action', style: S.button, disabled: busy || configuredDisabled, onClick: disableLevel }, '禁用'),
          E('button', {
            type: 'button',
            className: 'dsms-action',
            style: S.button,
            disabled: busy || configuredDisabled,
            onClick: () => setDraft(new Set(upstreamRoutes.map(routeKey))),
          }, '全选'),
          notice === undefined ? null : E('span', { style: S.status }, notice)))
      }

      if (catalogError !== undefined) {
        bodyChildren.push(E('div', { key: 'footer', style: S.actions },
          E('span', { style: S.status }, `模型目录不可用：${catalogError}`)))
      }

      if (notice !== undefined && selection.kind === 'default') {
        bodyChildren.push(E('div', { key: 'notice', style: S.actions }, E('span', { style: S.status }, notice)))
      }

      return E('div', { style: S.root },
        E('div', { style: S.rail }, ...railRows),
        E('div', { style: S.body }, ...bodyChildren))
    }

    // ------------------------------------------------------------- lifecycle

    // ------------------------------------------------- subagent model badge
    //
    // Both surfaces below answer one question: which route is this subagent
    // actually running on? The Host records it in the `modelSelection` Session
    // projection (`lastUsed` for the latest request, `next` for the coming one),
    // and the display names come from the same catalog the model selector reads.
    // Nothing here can change a selection.

    /**
     * Ask the Host for its model catalog. DSH 0.4 names the associated service
     * key `remote:models`; 0.3 only has `remote.models`, so try the new key first
     * and keep the dotted service name plus the gateway property as fallbacks.
     */
    const requestCatalog = (resolve) => {
      const direct = resolve('remote:models') ?? resolve('remote.models')
      if (direct !== undefined && typeof direct.catalog === 'function') return direct.catalog()
      const gateway = resolve('remote')
      let models
      try {
        models = gateway?.models
      } catch {
        models = undefined
      }
      if (models === undefined || typeof models.catalog !== 'function') return undefined
      return models.catalog()
    }

    /**
     * Lazily resolved `供应商:模型` labels.
     *
     * The catalog is fetched at most once per page. Until it arrives (or when the
     * service is unavailable) the raw ids are shown, so the badge never blocks on
     * the network and never renders an empty slot.
     */
    const createModelLabels = (resolve) => {
      const names = new Map()
      let loaded = false
      let pending
      const ensure = () => {
        if (loaded) return Promise.resolve()
        if (pending !== undefined) return pending
        pending = Promise.resolve(requestCatalog(resolve)).then((result) => {
          if (result === undefined || result.ok !== true || result.value === undefined) return
          for (const group of result.value.groups ?? []) {
            for (const model of group.models ?? []) {
              names.set(routeKey({ provider: group.id, model: model.id }), `${group.name}:${model.name}`)
            }
          }
          loaded = true
        }).catch(() => {
          // Keep the id fallback; the settings page reports catalog errors itself.
        }).finally(() => {
          pending = undefined
        })
        return pending
      }
      return {
        ensure,
        text(selection) {
          if (selection === null || selection === undefined) return undefined
          return names.get(routeKey(selection)) ?? `${selection.provider}:${selection.model}`
        },
      }
    }

    /** Re-render once, when the catalog arrives, so names replace ids. */
    const useModelLabel = (source, selection) => {
      const [, bump] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => {
        if (source === undefined) return undefined
        let alive = true
        void source.ensure().then(() => { if (alive) bump() })
        return () => { alive = false }
      }, [source])
      if (source === undefined || selection === null || selection === undefined) return undefined
      return source.text(selection)
    }

    /** The route the next model step would use, else the last one actually used. */
    const currentSelectionOf = (projection) => projection?.lastUsed ?? projection?.next ?? null

    /** Whether this Session belongs to a subagent, addressed or merely listed. */
    const useIsSubagent = (useSession, useSessions, sessionId) => {
      const addressed = useSession((snapshot) => snapshot?.subagent !== null && snapshot?.subagent !== undefined)
      const listed = useSessions((state) => sessionId === undefined
        ? false
        : state.byId[sessionId]?.origin === 'subagent')
      return addressed === true || listed === true
    }

    /** `conversation.composer.dock`: ambient line under a continuable subagent composer. */
    function SubagentModelDock(props) {
      const { useSession, useSessions, sessionId, useProjection, modelLabels } = props
      const isSubagent = useIsSubagent(useSession, useSessions, sessionId)
      const selection = currentSelectionOf(useProjection('modelSelection'))
      const label = useModelLabel(modelLabels, selection)
      if (!isSubagent || label === undefined) return null
      return E('div', { className: 'dsms-model-badge', title: label }, `子代理模型：${label}`)
    }

    /**
     * `conversation.composer` takeover for one-shot / unknown children.
     *
     * Upstream claims the same chain at priority -10 and replaces the resident
     * composer, so the docks that hang under it never render. This entry wins the
     * election and reproduces the read-only notice — its copy comes from the
     * upstream `subagent` locale namespace at runtime, with a built-in fallback —
     * and adds the model line the shipped notice does not show.
     */
    function OneShotSubagentComposer(props) {
      const { matched, useProjection, modelLabels, readOnlyText } = props
      const selection = currentSelectionOf(useProjection('modelSelection'))
      const label = useModelLabel(modelLabels, selection)
      const oneShot = matched?.reason === 'one-shot'
      return E('div', { className: 'dsms-readonly', role: 'status' },
        E('strong', { className: 'dsms-readonly-title' }, oneShot ? readOnlyText.oneShotTitle : readOnlyText.title),
        E('span', null, oneShot ? readOnlyText.oneShotBody : readOnlyText.unknownBody),
        label === undefined ? null : E('div', { className: 'dsms-model-badge', title: label }, `子代理模型：${label}`),
      )
    }
    /**
     * Wire the page to the services it needs. Everything is soft: a host that
     * lacks `configForms` or `workspaces` still renders, with the gap stated
     * instead of the whole bundle pending forever.
     */
    function apply(ctx) {
      const resolve = (name) => {
        try {
          return ctx.get(name)
        } catch {
          return undefined
        }
      }

      const getForm = () => {
        const forms = resolve('configForms')
        if (forms === undefined || typeof forms.get !== 'function') return undefined
        try {
          return forms.get(ENTRY_ID)
        } catch {
          return undefined
        }
      }

      const getUpstreamForm = () => {
        const forms = resolve('configForms')
        if (forms === undefined || typeof forms.get !== 'function') return undefined
        try {
          return forms.get(UPSTREAM_NS)
        } catch {
          return undefined
        }
      }

      // The gateway installs one traced service per Remote namespace, keyed
      // `remote:<namespace>` in 0.4 (and `remote.<namespace>` in 0.3), so the
      // models service is separate from the `remote` gateway. `requestCatalog`
      // tries the namespace service first and falls back to the gateway accessor.
      const loadCatalog = () => requestCatalog(resolve)

      const slots = resolve('slots')
      if (slots === undefined || typeof slots.register !== 'function') return

      ensureStyle()

      const modelLabels = createModelLabels(resolve)

      // Read-only copy comes from the upstream `subagent` namespace, so the box
      // follows the user's language; the fallback keeps it readable when that
      // package is older or absent.
      const subagentText = (() => {
        const fallback = {
          title: '此子智能体暂时只读',
          oneShotTitle: '一次性子智能体记录',
          oneShotBody: '一次性任务不支持后续消息，可在这里查看完整执行记录。',
          unknownBody: '读取子会话后才能确定是否可继续。',
        }
        const locale = resolve('locale')
        if (locale === undefined || typeof locale.bind !== 'function') return fallback
        let translate
        try {
          translate = locale.bind('subagent')
        } catch {
          return fallback
        }
        const read = (key, value) => {
          try {
            const text = translate(key)
            return typeof text === 'string' && text !== '' && text !== key ? text : value
          } catch {
            return value
          }
        }
        return {
          title: read('readonly.title', fallback.title),
          oneShotTitle: read('readonly.oneShot.title', fallback.oneShotTitle),
          oneShotBody: read('readonly.oneShot.body', fallback.oneShotBody),
          unknownBody: read('readonly.unknown.body', fallback.unknownBody),
        }
      })()

      // Ambient line under a continuable subagent's composer.
      ctx.effect(() => slots.inject('conversation.composer.dock', () => slots.register({
        name: 'conversation.composer.dock',
        id: 'subagent-model',
        order: 50,
        inject: () => ({ modelLabels }),
      }, SubagentModelDock)), 'dsh-subagent-model-scope: subagent model line')

      // One-shot / unknown children replace the resident composer upstream, so the
      // line has to live inside that takeover. -20 wins the descending election.
      ctx.effect(() => slots.inject('conversation.composer', () => slots.register({
        name: 'conversation.composer',
        priority: -20,
        select: (owner) => {
          const subagent = owner?.session?.subagent
          if (subagent === undefined || subagent === null) return null
          const mode = subagent.address?.mode
          if (mode === 'one-shot' || mode === 'unknown') return { reason: mode }
          return null
        },
        inject: () => ({ modelLabels, readOnlyText: subagentText }),
      }, OneShotSubagentComposer)), 'dsh-subagent-model-scope: one-shot composer')
      ctx.effect(() => slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: NS,
        order: 60,
        label: () => '子代理模型',
        inject: () => ({
          getForm,
          getUpstreamForm,
          getSessionsSource: () => resolve('sessions')?.list,
          getWorkspacesSource: () => resolve('workspaces')?.list,
          loadCatalog,
        }),
      }, ModelScopeSection)), 'dsh-subagent-model-scope: settings section')
    }

    // Only `slots` is a hard dependency: the page must still render on a host
    // that has not mounted the Remote gateway yet. The models service is looked
    // up lazily by service key (see `loadCatalog`) and degrades to a stated
    // reason instead of leaving the bundle pending.
    return { name: NS, inject: ['slots'], apply }
  },
})
