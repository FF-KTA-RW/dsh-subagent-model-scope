# dsh-subagent-model-scope

[简体中文](./README.md) | **English**

**A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that narrows the models a delegated subagent may use — per workspace and per session — and applies the change to sessions that are already running.**

DSH records a session's subagent model allow-list once, at creation, and only ever honours that first record. An existing session therefore keeps the allow-list it was born with, and the only way to change it is to start a new session. This plugin evaluates a per-session / per-workspace limit on every delegation call instead, so a live session picks up the narrower list immediately.

> It can only **narrow**. DSH's own `subagent-model-selection-settings` stays the upper bound, and this plugin intersects with it.

## Features

- **Immediate effect**: the next delegation follows the new rule — no restart, no new session.
- **Two scopes**: session beats workspace, workspace beats "unconfigured".
- **Three states**: an allow-list, inherit from the parent scope, or disable delegation in that scope.
- **Never widens**: always intersected with what DSH already allows.
- **Settings page**: workspace → session tree on the left, model checkboxes on the right; model display names come from the model catalog when available.

## Install

```sh
dsh plugin --profile <your profile> add dsh-subagent-model-scope
```

Or install a local checkout while developing:

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-subagent-model-scope
```

Restart DeepSeek Harness once after installing, then configure it under Settings → Subagent models.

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
        - provider: commandcode
          model: deepseek/deepseek-v4-pro
      <another-workspace-id>: []          # an empty list inherits; it is NOT "deny all"
    sessions:
      <session-id>: { disabled: true }    # this session may not delegate at all
```

| Value | Meaning |
|---|---|
| `[{ provider, model }, ...]` | The allow-list for that scope (still intersected with the upper bound) |
| `[]` or absent | That level is unconfigured and inherits from its parent |
| `{ disabled: true }` | No delegation at all from that scope (`subagent`, `subagent_fork`, `workflow`) |

Precedence: **session > workspace > unconfigured**. An empty list meaning "inherit" is deliberate — otherwise "clear the selection" and "deny everything" would be indistinguishable on disk.

## Environment variables

| Variable | Purpose |
|---|---|
| `DSH_SUBAGENT_MODEL_SCOPE_LOG` | Diagnostic log path; `off` disables it. Defaults to `~/.dsh/subagent-model-scope.log` |
| `DSH_PROFILE_DIR` | Profile directory `scripts/check-install.mjs` inspects; defaults to `~/.dsh/profiles/desktop` |
| `DSH_INSTALL_ANCHOR` | dsh installation anchor `package.json` for that script; derived from `process.execPath` by default |
| `DSH_CHECK_RESULT` | Where that script writes its report; defaults to the package root |

## How it works

1. The **Host half** registers one `tools.guard()` on the root context. Before every tool call the guard resolves the scope from the session id / cwd and returns a denial reason when the requested route is outside the allow-list.
2. **It also takes over the tools themselves.** A guard can only deny, never widen; to let a session use a model that upstream allowed only later, the plugin registers same-named `subagent` / `list_subagent_models` in `agent.ctx` and swaps the frozen policy for the live one.
3. The **client half** is a settings section; every write goes through `configForms` into the plugin's own namespace.

Diagnostics go to `~/.dsh/subagent-model-scope.log`, one line per event with a UTC timestamp. Read it first when something looks wrong.

## Known limitations

- `@deepseek-ai/schemastery` is supplied by the host. Running `node test/host-half.mjs` outside the Host cannot resolve it, so the plugin exports `Config = undefined` — the settings page disappears, but the guard and the tool takeover still work. Inside a real Host it always resolves; this only exists so the suite runs anywhere.
- A session that is **unarchived** has already had its config cleared at archive time and must be configured again.
- Deciding an existing session's allow-list depends on DSH's upstream event shape; re-check it after a major upstream change.
- The plugin shadows two tools and two system-prompt sections, so upstream changes to either need a matching update here.

## License

[MIT](./LICENSE)
