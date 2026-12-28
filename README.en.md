# dsh-subagent-model-scope

[简体中文](./README.md) | **English**

**[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin: configure the models a subagent may use, per workspace and per session — and have it apply to sessions that already exist.**

DSH's **Plugins → Subagents → Model selection** setting is global. This plugin adds a gate on the delegation path that resolves the scope on every call, so **the allow-list can be narrowed per workspace / per session and applies immediately to sessions that already exist.**

> The plugin still treats DSH's own **Plugins → Subagents → Model selection** as the upper bound of the subagent model list, and leaves DSH in overall control.

## Features

- **Immediate effect**: a config change applies on the next delegation — no DSH restart, no new session.
- **Two scopes**: exactly one layer is in effect at a time — session beats workspace; an unconfigured layer inherits the layer above it, and when neither is configured the **live DSH settings** apply (changing them takes effect at once, no new session needed).
- **Three states**: an allow-list / inherit from the layer above / disabled (that scope may not delegate at all).

## Usage

- **Enable the plugin**: turn on `dsh-subagent-model-scope` under Plugins.
- **Configure the allow-list**: open Settings → Subagent models, select a workspace (or expand it and select a session), tick the models that workspace / session may use, then save.
- **Three states**: a scope inherits the layer above by default. Ticking models and saving narrows it to exactly those models; **Inherit** hands control back to the layer above; **Disable** blocks all delegation from that workspace / session.

![Subagent model settings: workspace and session tree on the left, model allow-list on the right](assets/setting.png)

## Install

```sh
dsh plugin --profile <profile> add dsh-subagent-model-scope
```

Or install a local checkout while developing:

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-subagent-model-scope
```

Requires DSH **0.3.0-rc.2 through 0.3.0-rc.5**, or **0.4.0-rc.1 up to (not including) 0.5.0**. Outside that range DSH skips the plugin with a diagnostic rather than running it.

**Restart DeepSeek Harness** after installing.

### Working on the source

```sh
git clone https://github.com/FF-KTA-RW/dsh-subagent-model-scope.git
cd dsh-subagent-model-scope
npm test                       # every assertion, no dependencies needed
node scripts/check-install.mjs # can dsh actually load this package?
```

There is no build step: `index.js` is the Host half, and `client.js` is loaded directly by `window.__ModuleLoader__`.

## Configuration

Both fields are `.volatile()`, so writing them into the profile's `cordis.patch.yml` takes effect immediately.

```yaml
- id: subagent-model-scope
  name: dsh-subagent-model-scope
  config:
    workspaces:
      <workspace-id>:
        - provider: <provider-id>
          model: <vendor/model-id>
      <another-workspace-id>: []          # an empty list inherits; it is NOT "deny all"
    sessions:
      <session-id>: { disabled: true }    # this session may not delegate at all
```

| Value | Meaning |
|---|---|
| `[{ provider, model }, ...]` | The allow-list for that scope (still intersected with the DSH upper bound) |
| `[]` or absent | This layer is unconfigured and inherits the layer above |
| `{ disabled: true }` | No delegation from that scope (`subagent`, `subagent_fork`, `workflow`) |

Effective order: **session > workspace > DSH settings (live)**; an unconfigured layer inherits the one above, and an empty array means "this layer is unconfigured".

> "Inherit the DSH settings" reads the values on the settings page as they are right now: models added there become usable immediately and removed ones stop working immediately.
>
> The **Plugins → Subagents → Model selection** switch outranks every scope: while it is off, even a workspace or session with its own allow-list may only use the parent session's model — `subagent`, `subagent_fork` and `workflow` alike.

## Environment variables

| Variable | Purpose |
|---|---|
| `DSH_SUBAGENT_MODEL_SCOPE_LOG` | Diagnostic log path; `off` disables it. Defaults to `~/.dsh/subagent-model-scope.log` |
| `DSH_PROFILE_DIR` | Profile directory `scripts/check-install.mjs` inspects; defaults to `~/.dsh/profiles/desktop` |
| `DSH_INSTALL_ANCHOR` | dsh installation anchor `package.json` for that script; derived from `process.execPath` by default |
| `DSH_CHECK_RESULT` | Where that script writes its report; defaults to the package root |

## How it works

1. The **Host half** registers a `tools.guard()` on the root context. Before every tool call the guard resolves the scope from the session id: DSH 0.4 uses `Workspace.sessionIds` for workspace ownership, with DSH 0.3's old `workspace.path` cwd match as the fallback. An unconfigured scope is left alone, and a configured one returns a denial reason when the requested route falls outside its allow-list.
2. **It also takes over the tools themselves.** DSH 0.3's **Plugins → Subagents → Model selection** is a global live setting. The plugin registers same-named `subagent` / `list_subagent_models` in `agent.ctx` so the per-workspace / per-session rule is applied on top of that global ceiling. The replacements carry the shared `guidance` / `host: independent` fields. Workspace ownership reads DSH 0.4's `Workspace.sessionIds` (a subagent child inherits its creator's Workspace via `parentSession`), and the parent route reads `Agent.model.current()`, both with 0.3 fallbacks. They also follow upstream's default child route and empty-string route-field handling.
3. The **Client half** is a settings section; every write goes through `configForms` into the plugin's own namespace.

Diagnostics go to `~/.dsh/subagent-model-scope.log`, one line per event with a UTC timestamp. Read it first when something looks wrong.

## Known limitations

- `@deepseek-ai/schemastery` ships with DSH rather than as a dependency of this package. Running `npm test` with a plain Node cannot resolve it, so the plugin exports `Config = undefined`: the settings page cannot read or save config, while the guard and the tool takeover are unaffected. This is a test-environment behaviour; it does not happen inside DSH.
- A session that is **unarchived** has already had its config cleared at archive time and must be configured again.
- The Host takeover uses the `tool-subagent` contract shared by DSH 0.3.0-rc.2 and 0.4.0-rc.1; re-check those internal contracts after a major DSH change.
- The plugin shadows two tools and registers the `tool:subagent` guidance and `tool:subagent:depth` context, so upstream changes to those APIs need a matching update here.
- On DSH 0.4, multi-level subagent Workspace ownership follows `parentSession` through the live SessionStore. If a restart restores only a grandchild while its intermediate parent is not in the live store, the chain stops and workspace-level limits fall back to the DSH global settings (the full asynchronous lineage query is not wired in yet).

## License

[MIT](./LICENSE). See [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) for the upstream MIT notices.
