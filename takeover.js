/**
 * Takeover of the upstream delegation tools, so that the per-Scope allow-lists
 * this plugin owns actually decide which model a subagent runs on — including
 * for Sessions that were created before the allow-list existed.
 *
 * Why a takeover is needed at all
 * -------------------------------
 * Upstream `@deepseek-ai/dsh-tool-subagent` reads the Host-level
 * `subagentModelSelection` setting live on each delegation, but that list is
 * global. It has no per-workspace or per-session narrowing. This module shadows
 * the upstream `subagent` and `list_subagent_models` definitions in each Agent's
 * own scope and evaluates the plugin scope before falling back to the Host
 * allow-list. The copies track the 0.3.0-rc.2 upstream contract plus its
 * 0.4.0-rc.1 change: live allowedRoutes / defaultRoute, route-field normalization,
 * `guidance`, `host: independent`, and `parent.model.current()` as the parent
 * selection source.
 *
 * `ctx.subagents.startActivation()` itself validates nothing but provider,
 * capabilities, depth and a live parent, so a tool that does its own validation
 * can start a child on any routable model.
 *
 * `ToolsService.register()` lets a registration in an Agent's own Context shadow
 * the global tool of the same name, which is how this module replaces the tool
 * without disabling the upstream plugin.
 *
 * What is replaced, and what is not
 * ---------------------------------
 * Only the route validation swaps its baseline. Preset resolution, agentOptions
 * assembly, route preflight and activation keep upstream semantics: the pieces
 * that upstream does not export from its built entry point are reproduced here
 * function-for-function from `src/index.ts` and `src/model-selection.ts`, and the
 * helpers it exposes through this plugin (`parentModelSelection`,
 * `delegationDepthOf`, `defineTool`) are injected by the caller.
 *
 * A Scope with no plugin-level allow-list keeps behaving like 0.3.x / 0.4 upstream:
 * this module then reads the same live Host setting.
 *
 * This file deliberately has no static import of any `@deepseek-ai/*` package.
 * Those are injected by `index.js`, which loads them defensively, so that a host
 * whose layout differs can still run the guard half of this plugin.
 */

import { disabledLabel, formatRoutes, normalizeRoutes, routeKey } from './scope-policy.js'

/** Upstream's own wording for the delegation tools this module mirrors. */
const SUBAGENT_DESCRIPTION = 'Delegate a self-contained task to a subagent (a separate agent that works in its own context)'
  + ' to offload focused, independent work — research, a scoped implementation, an analysis — so it does not consume'
  + ' this conversation\'s context. The subagent returns its result, not its intermediate steps.'
const PROMPT_DESCRIPTION = 'The complete, self-contained task for the subagent. It does not share this conversation\'s'
  + ' context, so include everything it needs.'

/**
 * Upstream guidance text for the shared `tool:subagent` section.
 *
 * 0.3.0 attaches it as ToolDefinition.guidance; ToolsService renders the section
 * while the viewing scope's registrations resolve the owning tool (PTC root
 * included) and passes the available tool names sorted. The text matches the
 * 0.3.0-rc.2 wording, including the subagent concurrency limit and retirement.
 * @param {string} names - the visible delegation tools, already joined for prose.
 * @param {number} limit - current maximum number of active subagents.
 * @returns {string}
 */
function guidanceFor(names, limit) {
  return `Start independent delegations with ${names} together in one assistant message and continue useful work while`
    + ` they run. The concurrency limit of all the subagents is ${limit}. When only waiting for their results remains,`
    + ' end your turn instead of sleeping or polling; the next result starts a new turn. Collect the subagent results'
    + ' required to complete the task before giving the user a final answer.\n\nBash, formatters, code generators, and'
    + ' scripts can overwrite concurrent edits without conflict detection; coordinate their changes explicitly. The'
    + ' agent integrating the work must review the final diff and run relevant tests.'
}

// ---------------------------------------------------------------------------
// Upstream helpers that are not exported from the built lib entry points.
// Reproduced verbatim in behaviour from dsh-tool-subagent/src/model-selection.ts
// and dsh-tool-subagent/src/preset-selection.ts.
// ---------------------------------------------------------------------------

/**
 * Whether an optional string tool argument carries a value. Some models send
 * `""` for optional fields they leave unset.
 * @param {string | undefined} value
 * @returns {boolean}
 */
export function hasText(value) {
  return value !== undefined && value !== ''
}

/**
 * Read model-facing route fields from tool arguments, treating an empty string as an omitted field.
 * @param {{ provider?: string, model?: string, reasoning_effort?: string }} args
 * @returns {{ provider?: string, model?: string, reasoning_effort?: string }}
 */
export function delegationModelRequest(args) {
  return {
    ...hasText(args?.provider) ? { provider: args.provider } : {},
    ...hasText(args?.model) ? { model: args.model } : {},
    ...hasText(args?.reasoning_effort) ? { reasoning_effort: args.reasoning_effort } : {},
  }
}

/** Whether the model asked for an explicit child route. */
export function hasDelegationModelRequest(request) {
  if (request === null || typeof request !== 'object') return false
  return request.provider !== undefined || request.model !== undefined || request.reasoning_effort !== undefined
}

/** Whether the deployment pinned a child route in the tool configuration. */
export function hasConfiguredLlmSelection(options) {
  if (options === null || options === undefined || typeof options !== 'object') return false
  return options.provider !== undefined || options.model !== undefined || options.reasoningEffort !== undefined
}

function assertNonEmptyText(value, field) {
  if (value === undefined) return
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`child LLM \`${field}\` must be non-empty`)
  }
}

/** Human label for a resolved scope, mirroring scope-policy.js wording. */
function scopeLabel(policy) {
  if (policy?.source === 'session') return `本会话（${policy.key}）`
  if (policy?.source === 'workspace') return `本工作区（${policy.key}）`
  if (policy?.source === 'upstream') return 'DSH 设置'
  return '本会话'
}

/**
 * Reject a route the effective policy does not allow.
 *
 * When this plugin owns the policy the message names the Scoped allow-list, so
 * the model can pick a usable route on the next attempt instead of guessing.
 */
export function assertAllowedModelSelection(policy, parentSelection, route) {
  const allowed = policy === undefined
    ? route.provider === parentSelection?.provider && route.model === parentSelection?.model
    : policy.routes.some(candidate => candidate.provider === route.provider && candidate.model === route.model)
  if (allowed) return

  if (policy !== undefined) {
    const listed = policy.routes.length === 0 ? '(none)' : formatRoutes(policy.routes)
    throw new Error(`child LLM route "${route.provider}/${route.model}" is not allowed for this Session`
      + `; ${scopeLabel(policy)}允许的子代理模型：${listed}`)
  }
  throw new Error(`child LLM route "${route.provider}/${route.model}" is not allowed for this Session`
    + '; without a recorded model-selection policy, explicit selection is limited to the parent route')
}

/**
 * Resolve the child `agentOptions` for one call.
 * Mirrors upstream `requestedAgentOptions`.
 */
export function requestedAgentOptions(configured, request, enabled, policy, parentSelection) {
  if (!hasDelegationModelRequest(request)) return configured
  if (!enabled) throw new Error('child model selection is disabled for this tool instance')
  assertNonEmptyText(request.provider, 'provider')
  assertNonEmptyText(request.model, 'model')
  assertNonEmptyText(request.reasoning_effort, 'reasoning_effort')
  if (request.provider === undefined || request.model === undefined) {
    if (request.reasoning_effort === undefined) {
      throw new Error('child LLM `provider` and `model` must be supplied together')
    }
    throw new Error('child LLM `reasoning_effort` requires both `provider` and `model`; supply both or omit all three fields')
  }
  assertAllowedModelSelection(policy, parentSelection, { provider: request.provider, model: request.model })
  return {
    ...configured,
    provider: request.provider,
    model: request.model,
    reasoningEffort: request.reasoning_effort === undefined ? undefined : request.reasoning_effort,
  }
}

/**
 * Ask the LLM service to confirm the route resolves before an agent is created.
 * Mirrors upstream `preflightChildLlmRoute`.
 */
export async function preflightChildLlmRoute(llm, parentSelection, requested, signal, inheritParentReasoningEffort = true) {
  const provider = requested?.provider ?? parentSelection?.provider
  const model = requested?.model ?? parentSelection?.model
  if (provider === undefined || model === undefined) {
    throw new Error('cannot select child LLM values without an effective provider and model')
  }
  const routeChanged = provider !== parentSelection?.provider || model !== parentSelection?.model
  const reasoningEffort = requested?.reasoningEffort
    ?? (inheritParentReasoningEffort && !routeChanged ? parentSelection?.reasoningEffort : undefined)
  await llm.resolveCallConfig({
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }, signal)
}

/**
 * Preset selection for one delegation tool.
 * Mirrors upstream `SubagentPresetSelection`.
 */
export class PresetSelection {
  constructor(config) {
    this.config = config ?? {}
    const { agentPreset, allowedAgentPresets } = this.config
    if (allowedAgentPresets === undefined) return
    if (new Set(allowedAgentPresets).size !== allowedAgentPresets.length) {
      throw new Error('tool-subagent: allowedAgentPresets contains duplicate preset ids')
    }
    if (agentPreset !== undefined && !allowedAgentPresets.includes(agentPreset)) {
      throw new Error('tool-subagent: agentPreset must be included in allowedAgentPresets')
    }
  }

  get choices() {
    return this.config.allowedAgentPresets
  }

  get description() {
    const fallback = this.config.agentPreset === undefined
      ? 'Omit to inherit the parent agent\'s current preset.'
      : `Omit to use ${this.config.agentPreset}.`
    return `Agent preset for this child. ${fallback}`
  }

  resolve(request) {
    const id = request?.agent_preset
    if (id === undefined) return this.config.agentPreset
    if (this.choices === undefined) throw new Error('agent_preset selection is disabled for this tool instance')
    if (typeof id !== 'string' || !this.choices.includes(id)) {
      throw new Error(`agent_preset must be one of: ${this.choices.join(', ')}`)
    }
    return id
  }
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

/**
 * Build the replacement `subagent`-shaped tool.
 *
 * @param {object} ctx - plugin Context.
 * @param {object} options
 * @param {object} options.config - upstream tool-subagent configuration
 *   (`provider`, `toolName`, `agentOptions`, `maxDepth`, `agentPreset`,
 *   `allowedAgentPresets`).
 * @param {(agent: object) => { routes: object[], source: string, key: string, ceiling: object[] | undefined } | undefined} options.policyFor
 *   Effective allow-list for a calling agent; `undefined` means "no plugin-level
 *   limit", in which case the live DSH Host setting applies (only the parent route
 *   may be selected when the Host setting is unavailable).
 * @param {object} options.helpers - `{ defineTool, parentModelSelection }`.
 * @param {() => void} [options.onDiagnostic]
 * @returns {object} ToolDefinition
 */
export function createDelegationTool(ctx, options) {
  const { config, policyFor, helpers } = options
  const { defineTool, parentModelSelection } = helpers
  const toolName = config.toolName ?? 'subagent'
  const presets = new PresetSelection(config)
  const report = options.onDiagnostic ?? (() => {})

  return defineTool({
    name: toolName,
    host: 'independent',
    guidance: {
      section: 'tool:subagent',
      order: 'TOOL_SUBAGENT',
      retirement: 'The subagent delegation tools are no longer available. Their instructions no longer apply.',
      text: available => guidanceFor(available.map(name => `\`${name}\``).join(' or '), ctx.get('subagents')?.maxActiveSubagents),
    },
    description: SUBAGENT_DESCRIPTION
      + ' This tool starts an independently managed subagent and immediately returns its name. If you are still online'
      + ' when it finishes, the runtime automatically delivers its completion notice. The notice includes the final'
      + ' answer unless the child sent you a message just before finishing.'
      + ' Use `send_message` to steer it while running or continue its conversation after it finishes.'
      + ' Omit `provider`, `model`, and `reasoning_effort` to use child defaults, falling back to compatible parent'
      + ' values. When you do choose, the route must be inside the model scope configured for this Session.',
    parameters: {
      cwd: {
        type: 'string',
        description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it.'
          + ' Later directory changes in either agent are independent.',
      },
      description: {
        type: 'string',
        required: true,
        description: 'A short (3-5 word) description of the delegated task, for display. '
          + "Use the language of the user's current request.",
      },
      name: {
        type: 'string',
        description: 'Optional short name for the subagent, unique among the subagents you create: lower-case letters, '
          + 'digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent.'
          + ' Omitted names default to agent-1, agent-2, and so on.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: PROMPT_DESCRIPTION,
      },
      ...presets.choices === undefined ? {} : {
        agent_preset: {
          type: 'string',
          enum: [...presets.choices],
          description: presets.description,
        },
      },
      provider: {
        type: 'string',
        description: 'Child LLM provider id; requires `model`.',
      },
      model: {
        type: 'string',
        description: 'Model id within that provider; requires `provider`.',
      },
      reasoning_effort: {
        type: 'string',
        description: 'Reasoning effort id; requires `provider` and `model`. Omit to use the selected model\'s default,'
          + ' even when it matches the parent or configured route.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error('subagent tool requires a calling agent (exec.agent was undefined)')

      // `ctx.get()` is the inject-free service channel; `ctx.subagents` would
      // throw in a Context that does not declare it.
      const subagents = ctx.get('subagents')
      if (subagents === undefined) {
        throw new Error('cannot start a subagent because the `subagents` service is unavailable')
      }
      const provider = subagents.getProvider(config.provider)
      if (provider === undefined) {
        throw new Error(`subagent provider "${config.provider}" is not registered`)
      }
      const providerRouteDefaults = provider.agentRouteDefaults
      const agentPreset = presets.resolve(args)
      const modelRequest = delegationModelRequest(args)
      const parentSelection = parentModelSelection(parent)

      // The single behavioural difference from upstream: the baseline is the
      // plugin's live per-Scope allow-list (already intersected with the live
      // upstream ceiling) instead of the Host's global allow-list.
      const scoped = policyFor(parent)
      // A disabled Scope refuses before any route is even considered. The guard
      // already denies this call; repeating it here keeps the refusal readable
      // even if the guard half is unavailable.
      if (scoped?.disabled === true) {
        report(`a disabled scope refused a delegation at the tool layer: ${disabledLabel(scoped)}`)
        throw new Error(`subagent model scope: ${config.toolName ?? 'subagent'} 被拒绝：${disabledLabel(scoped)}`)
      }
      const modelSelectionPolicy = scoped === undefined
        ? undefined
        : scoped.selectionEnabled === false
          // The live DSH settings have model selection switched off, so a child
          // may only run on the parent's own route.
          ? {
            routes: parentSelection?.provider === undefined || parentSelection?.model === undefined
              ? []
              : [{ provider: parentSelection.provider, model: parentSelection.model }],
            source: scoped.source,
            key: scoped.key,
          }
          : { routes: scoped.routes, source: scoped.source, key: scoped.key }

      // DSH 0.3.0+ Host default child route. It only replaces parent
      // inheritance: a provider's agentRouteDefaults or tool agentOptions win.
      const settingsRoute = hasDelegationModelRequest(modelRequest)
        ? undefined
        : providerRouteDefaults === undefined
            && config.agentOptions?.provider === undefined
            && config.agentOptions?.model === undefined
          ? ctx.get('subagentModelSelection')?.defaultRoute?.()
          : undefined

      const requiresRoutePreflight = hasDelegationModelRequest(modelRequest)
        || hasConfiguredLlmSelection(config.agentOptions)
        || settingsRoute !== undefined
      const configuredChildAgentOptions = settingsRoute !== undefined
        ? { ...config.agentOptions, ...settingsRoute, reasoningEffort: undefined }
        : requiresRoutePreflight && providerRouteDefaults !== undefined
          ? { ...providerRouteDefaults, ...config.agentOptions }
          : config.agentOptions
      const requested = requestedAgentOptions(
        configuredChildAgentOptions,
        modelRequest,
        true,
        modelSelectionPolicy,
        parentSelection,
      )

      if (provider.continuable !== true && requiresRoutePreflight) {
        const llm = ctx.get('llm')
        if (llm === undefined) {
          throw new Error('cannot resolve the selected child LLM route because the `llm` service is unavailable')
        }
        const inheritParentReasoningEffort = providerRouteDefaults === undefined
          && !hasDelegationModelRequest(modelRequest)
          && settingsRoute === undefined
        await preflightChildLlmRoute(llm, parentSelection, requested, exec.signal, inheritParentReasoningEffort)
        if (subagents.getProvider(config.provider) !== provider) {
          throw new Error(`subagent provider "${config.provider}" changed while resolving the child LLM route; retry the delegation`)
        }
      }

      exec.signal.throwIfAborted()
      const maxDepth = subagents.resolveMaxDepth(config.maxDepth)
      const started = await subagents.startActivation({
        provider: config.provider,
        label: args.description,
        ...args.name === undefined ? {} : { name: args.name },
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        ...args.cwd === undefined ? {} : { cwd: args.cwd },
        ...agentPreset === undefined ? {} : { agentPreset },
        ...requested === undefined ? {} : { agentOptions: requested },
        ...maxDepth === undefined ? {} : { maxDepth },
        signal: exec.signal,
        delivery: 'parent',
      })
      if (scoped !== undefined && scoped.routes.length === 0) {
        report('a configured scope delegated with an empty allow-list; the child inherited the parent route')
      }
      return { kind: 'activation', name: started.name }
    },
  })
}

/**
 * Build a `list_subagent_models` replacement that reports the plugin's effective
 * allow-list (scope intersected with the live Host setting), not the global list.
 *
 * Upstream reads the global Host setting, so a configured scope must answer from
 * its own live scope to avoid advertising a route that delegation will reject.
 *
 * @param {object} ctx - plugin Context.
 * @param {object} options - same `policyFor` as above.
 * @returns {object} ToolDefinition
 */
export function createDiscoveryTool(ctx, options) {
  const { defineTool, parentModelSelection } = options.helpers
  const { policyFor } = options

  /**
   * The routes this tool may advertise for one calling Agent.
   *
   * Same precedence as the delegation tool, plus upstream's last-resort
   * fallback: with no policy at all, the only route a child may take is the
   * parent's own, so that is the single entry advertised.
   * @param {object} agent
   * @returns {{ routes: object[] | undefined, selectionEnabled: boolean, disabled?: object }}
   */
  const routesFor = (agent) => {
    const scoped = policyFor(agent)
    if (scoped !== undefined) {
      if (scoped.disabled === true) return { routes: [], selectionEnabled: true, disabled: scoped }
      if (scoped.selectionEnabled === false) {
        // Model selection is switched off in the live DSH settings: advertise the
        // parent route only, and say that explicit selection is unavailable.
        const parentSelection = parentModelSelection(agent)
        if (parentSelection?.provider === undefined || parentSelection?.model === undefined) {
          throw new Error('cannot discover child LLM routes without a parent provider and model')
        }
        return {
          routes: [{ provider: parentSelection.provider, model: parentSelection.model }],
          selectionEnabled: false,
        }
      }
      return { routes: scoped.routes, selectionEnabled: true }
    }
    const parentSelection = parentModelSelection(agent)
    if (parentSelection?.provider === undefined || parentSelection?.model === undefined) {
      throw new Error('cannot discover child LLM routes without a parent provider and model')
    }
    return {
      routes: [{ provider: parentSelection.provider, model: parentSelection.model }],
      selectionEnabled: false,
    }
  }

  /**
   * The shape the caller must pass, spelled out for every answer.
   *
   * `provider` and `model` are two separate arguments: a model id may itself
   * contain slashes (`google/gemini-3.8-flash`), so a combined `provider/model`
   * string is not a valid `model`. Saying so on every reply costs one line and
   * removes the single most common misreading of this listing.
   */
  const howToDelegate = '`provider` and `model` are two separate arguments to `subagent`; pass the model id exactly as'
    + ' listed here, without the provider. For example: `subagent({ provider: "example-provider",'
    + ' model: "vendor/model-id", description: "...", prompt: "..." })`.'

  /** One model, as `modelId — name`, never with a `provider/` prefix. */
  const modelLine = (model) => `${model.id} — ${model.name}`
    + (typeof model.description === 'string' && model.description !== '' ? `: ${model.description}` : '')

  return defineTool({
    name: 'list_subagent_models',
    host: 'independent',
    description: 'List the LLM routes a `subagent` delegation may use in this Session. Call it with no arguments for'
      + ' providers, with `provider` for that provider\'s models, and with `provider` + `model` for the reasoning'
      + ' efforts that model accepts. Model ids are listed without their provider; `provider` and `model` are two'
      + ' separate arguments. Only routes inside the configured model scope are ever reported.',
    parameters: {
      provider: {
        type: 'string',
        description: 'Provider id to list models for. Omit to list providers.',
      },
      model: {
        type: 'string',
        description: 'Model id to inspect for reasoning efforts. Requires `provider`.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('list_subagent_models requires a calling agent')
      const llm = ctx.get('llm')
      if (llm === undefined) {
        throw new Error('cannot list subagent models because the `llm` service is unavailable')
      }
      if (args.model !== undefined && args.provider === undefined) {
        throw new Error('`model` requires `provider`')
      }

      const resolved = routesFor(agent)
      if (resolved.disabled !== undefined) {
        throw new Error(`subagent model scope: ${disabledLabel(resolved.disabled)}`)
      }
      const allowed = normalizeRoutes(resolved.routes ?? [])
      const allowedProviders = new Set(allowed.map(route => route.provider))

      if (args.provider === undefined) {
        const providers = await llm.listProviders()
        const lines = providers
          .filter(provider => allowedProviders.has(provider.id))
          .map((provider) => {
            const models = allowed.filter(route => route.provider === provider.id)
            return `${provider.id} — ${provider.name} (${models.length} model${models.length === 1 ? '' : 's'})`
          })
        if (lines.length === 0) {
          return 'No subagent models are allowed for this Session; `subagent` will run on the parent route.'
        }
        return `Providers allowed for \`subagent\` in this Session (${lines.length}):\n${lines.join('\n')}`
          + `\n\nCall again with \`provider\` to list that provider's model ids.\n${howToDelegate}`
      }

      if (typeof args.provider !== 'string' || args.provider.trim() === '') {
        throw new Error('`provider` must be non-empty')
      }
      const providerId = args.provider
      if (!allowedProviders.has(providerId)) {
        const available = [...allowedProviders].join(', ') || '(none)'
        throw new Error(`LLM provider "${providerId}" is not allowed for this Session; available providers: ${available}`)
      }
      const providerRoutes = allowed.filter(route => route.provider === providerId)

      if (args.model === undefined) {
        const models = resolved.selectionEnabled
          ? (await llm.listModels(providerId)).filter(model => providerRoutes.some(route => route.model === model.id))
          : [await llm.resolveModelInfo(providerId, providerRoutes[0].model, exec.signal)]
        const lines = models.map(model => modelLine(model))
        return `Models allowed for \`subagent\` on ${providerId} (${lines.length}):\n${lines.join('\n')}`
          + `\n\n${howToDelegate}`
      }

      if (!providerRoutes.some(route => route.model === args.model)) {
        throw new Error(`child LLM route "${providerId}/${args.model}" is not allowed for this Session;`
          + ` allowed: ${formatRoutes(providerRoutes)}`)
      }
      const info = await llm.resolveModelInfo(providerId, args.model, exec.signal)
      const efforts = info.reasoning?.efforts ?? []
      const defaultEffort = info.reasoning?.defaultEffort
      const heading = `\`subagent\` on ${providerId} with model \`${args.model}\` (${info.name})`
      if (efforts.length === 0) {
        return `${heading}\nReasoning efforts: (this model declares none)\n\n${howToDelegate}`
      }
      const list = efforts.map((effort) => {
        const label = `${effort.id}${effort.id === defaultEffort ? ' (default)' : ''} — ${effort.name}`
        return effort.description === undefined ? label : `${label}: ${effort.description}`
      }).join('\n')
      return `${heading}\nReasoning efforts:\n${list}\n\nPass \`reasoning_effort\` alongside \`provider\` and \`model\`.`
    },
  })
}

/**
 * Register the replacement tools and the depth context inside one Agent's own
 * scope.
 *
 * Registrations made through `agent.ctx` land in that Agent's layer, which wins
 * over the global tool of the same name, and unwind when the Agent is disposed.
 * DSH 0.3.0+ registers each ToolDefinition.guidance's section inside
 * ToolsService.register(); `systemPrompt.context()` follows the same
 * scoped-shadow rule for the depth hint, so these replace upstream's
 * contributions instead of duplicating them.
 *
 * The caller owns the lifetime, and deliberately does not wrap this call in
 * `agent.ctx.effect()`: those registrations are bound to the Agent's fiber, so
 * they would outlive a plugin reload and then collide with the replacement's
 * identical names ("duplicates within one layer"). Returning the disposer lets
 * `index.js` tie every Agent's registrations to the plugin's own effect instead,
 * which is what makes a hot reload apply to Agents that are already running.
 *
 * @param {object} agent
 * @param {object} definitions - `{ delegation, discovery }` ToolDefinitions.
 * @param {object} options
 * @param {string} options.toolName - the delegation tool name being replaced.
 * @param {number | 'provider-managed' | undefined} options.maxDepth - upstream config.
 * @param {(agent: object) => number} options.delegationDepthOf - injected helper.
 * @param {() => void} [options.onInstalled]
 * @returns {() => void} disposer for every registration made here.
 */
export function installInAgent(agent, definitions, options) {
  const scope = agent.ctx
  const { toolName, maxDepth: configuredMaxDepth, delegationDepthOf } = options
  const report = options.onDiagnostic ?? (() => {})

  // `ctx.get()` never requires an inject declaration; a property access such as
  // `scope.tools` does, and this module runs inside a Context whose inject list
  // it does not control.
  const tools = scope.get?.('tools')
  const prompts = scope.get?.('systemPrompt')
  const subagents = scope.get?.('subagents')
  const disposers = []

  for (const definition of [definitions.discovery, definitions.delegation]) {
    if (definition === undefined) continue
    try {
      disposers.push(tools.register(definition))
    } catch (error) {
      // A host that already registered these names in this layer is not fatal:
      // the guard half of the plugin still narrows the upstream tool.
      report(`could not shadow ${definition.name}: ${String(error)}`)
    }
  }

  try {
    // DSH 0.3.0+ registers the delegation guidance from ToolDefinition.guidance
    // inside ToolsService; it resolves visibility against scoped registrations
    // (works for both the native and the PTC root). The depth context below
    // keeps the upstream name, so this Agent-scoped entry shadows upstream's.
    disposers.push(prompts.context({
      name: `tool:${toolName}:depth`,
      order: prompts.getContextOrder('SUBAGENT_DELEGATION'),
      text: (context) => {
        try {
          if (context.agent === undefined) return ''
          const max = subagents.resolveMaxDepth(configuredMaxDepth)
          if (max === undefined) return ''
          const depth = delegationDepthOf(context.agent)
          if (depth < max) return ''
          return `Delegation depth for \`${toolName}\`: current ${depth}, maximum ${max}, remaining levels 0.`
            + ` Do not call \`${toolName}\` at this depth; carry out the work directly.`
        } catch {
          return ''
        }
      },
    }))
  } catch (error) {
    report(`could not restore the delegation guidance: ${String(error)}`)
  }

  options.onInstalled?.()
  return () => { for (const dispose of disposers) dispose() }
}

export { routeKey }
