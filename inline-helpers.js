/**
 * Local copies of the three upstream helpers the takeover needs.
 *
 * Why these exist
 * ---------------
 * A `link:` dependency makes this plugin's real path live outside the profile
 * directory. The Host rewrites Node's module resolution only for importers that
 * sit *inside* a layer it manages (`hasInterceptionLayerForUrl(parent)` in
 * `dsh-app-boot/src/profile-resolution/resolver.ts`), so a bare
 * `import('@deepseek-ai/dsh-tools')` from the linked directory resolves or fails
 * depending on how the module happened to enter the graph. Observed in practice:
 * the same code and the same junction succeeded on one hot reload and failed on
 * the next.
 *
 * That intermittency is unacceptable for the takeover half of this plugin — a
 * failed import silently degrades the plugin to "guard only", which is exactly
 * the behaviour this plugin exists to fix. So the three helpers are reproduced
 * here, and `index.js` prefers the upstream import but falls back to these.
 *
 * Equivalence
 * -----------
 * - `defineTool` reproduces the subset of `dsh-tools/src/schema.ts` that the two
 *   tool definitions in `takeover.js` actually use: a per-property parameter map
 *   with `required: true` collected into the root `required` array, scalar
 *   `type`/`enum`/`const` nodes, and the object-rooted output schema. Argument
 *   validation mirrors `validateJsonSchemaValue` in `dsh-tools/src/json-schema.ts`
 *   for that same subset, including its diagnostic wording and its ordering
 *   (schema property order, then undeclared properties).
 * - `parentAgentOptionsForDelegation` and `delegationDepthOf` are verbatim from
 *   `dsh-subagent/lib/index.js`.
 */

/**
 * One argument-validation failure, shaped like the upstream transport error.
 */
export class LocalToolArgsError extends Error {
  /**
   * @param {string[]} violations
   */
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.code = 'INVALID_ARGS'
    this.violations = violations
  }
}

/**
 * Compile one scalar schema author node into the enforced raw shape.
 * @param {string} path
 * @param {Record<string, unknown>} input
 * @returns {Record<string, unknown>}
 */
function compileScalar(path, input) {
  const node = { type: input.type }
  if (typeof input.description === 'string') node.description = input.description
  if (typeof input.title === 'string') node.title = input.title
  if (Object.hasOwn(input, 'enum')) {
    if (!Array.isArray(input.enum) || input.enum.length === 0) {
      throw new Error(`${path}.enum must be a non-empty array of scalar values`)
    }
    node.enum = [...input.enum]
  }
  if (Object.hasOwn(input, 'const')) node.const = input.const
  return node
}

/**
 * Compile an explicit object schema node, the shape `output.schema` uses.
 * @param {string} path
 * @param {Record<string, unknown>} input
 * @param {boolean} allowRequired
 * @returns {Record<string, unknown>}
 */
function compileObject(path, input, allowRequired) {
  if (typeof input.additionalProperties !== 'boolean') {
    throw new Error(`${path}.additionalProperties must be explicitly true or false`)
  }
  const node = { type: 'object', additionalProperties: input.additionalProperties }
  if (typeof input.description === 'string') node.description = input.description
  const properties = input.properties
  if (properties !== undefined) {
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
      throw new Error(`${path}.properties must be an object of value schemas`)
    }
    const compiled = {}
    const required = []
    for (const [key, property] of Object.entries(properties)) {
      const propertyPath = `${path}.properties.${key}`
      if (typeof property !== 'object' || property === null || Array.isArray(property)) {
        throw new Error(`${propertyPath} must be a value schema object`)
      }
      if (Object.hasOwn(property, 'required')) {
        if (allowRequired && property.required !== true) {
          throw new Error(`${propertyPath}.required must be true when present`)
        }
        if (property.required === true) required.push(key)
      }
      compiled[key] = compileValue(propertyPath, property, allowRequired)
    }
    node.properties = compiled
    if (required.length > 0) node.required = required
  }
  return node
}

/**
 * Compile one author value schema.
 * @param {string} path
 * @param {Record<string, unknown>} input
 * @param {boolean} allowRequired
 * @returns {Record<string, unknown>}
 */
function compileValue(path, input, allowRequired) {
  if (input.type === 'object') return compileObject(path, input, allowRequired)
  if (input.type === 'array') {
    const node = { type: 'array' }
    if (typeof input.description === 'string') node.description = input.description
    if (input.items !== undefined) node.items = compileValue(`${path}.items`, input.items, false)
    return node
  }
  return compileScalar(path, input)
}

/**
 * Compile the implicit open parameter object into raw JSON Schema.
 * @param {Record<string, Record<string, unknown>>} spec
 * @returns {Record<string, unknown>}
 */
function parameterSchemaToJsonSchema(spec) {
  for (const [key, property] of Object.entries(spec)) {
    if (typeof property !== 'object' || property === null || Array.isArray(property)) {
      throw new Error(`parameters.${key} must be a value schema object`)
    }
    if (Object.hasOwn(property, 'required') && property.required !== true) {
      throw new Error(`parameters.${key}.required must be true when present`)
    }
    if (property.type === 'object' || property.type === 'array') {
      throw new Error(`parameters.${key}.type must be a scalar (the parameter root is the only object node)`)
    }
  }
  const compiled = compileObject('parameters', { type: 'object', additionalProperties: true, properties: spec }, true)
  // The implicit parameter root is authored without an openness declaration.
  delete compiled.additionalProperties
  return compiled
}

/**
 * Compile one output value schema to raw JSON Schema.
 * @param {Record<string, unknown>} spec
 * @returns {Record<string, unknown>}
 */
function valueSchemaToJsonSchema(spec) {
  return compileValue('schema', spec, false)
}

/**
 * Whether one value belongs to the plain-JSON record domain.
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainJsonRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Root-aware diagnostic path, matching upstream's empty sentinel. */
function diagnosticPath(path) {
  return path === '' ? 'arguments' : path
}

/** Append one object property without a leading dot at the implicit root. */
function propertyPath(path, key) {
  return path === '' ? key : `${path}.${key}`
}

/**
 * Validate one scalar node after its primitive type check.
 * @param {Record<string, unknown>} node
 * @param {unknown} value
 * @param {string} path
 * @returns {string[]}
 */
function checkScalarValue(node, value, path) {
  const allowed = Object.hasOwn(node, 'enum') ? node.enum : undefined
  if (allowed !== undefined && !allowed.includes(value)) {
    return [`"${diagnosticPath(path)}" must be one of ${JSON.stringify(allowed)}`]
  }
  if (Object.hasOwn(node, 'const') && value !== node.const) {
    return [`"${diagnosticPath(path)}" must be ${JSON.stringify(node.const)}`]
  }
  return []
}

/**
 * Validate one value against one compiled schema, collecting path-qualified
 * violations in upstream's order: missing required properties, then declared
 * properties in schema order, then undeclared properties.
 * @param {Record<string, unknown>} schema
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} violations
 * @returns {void}
 */
function checkValue(schema, value, path, violations) {
  if (schema.type === 'object') {
    if (!isPlainJsonRecord(value)) {
      violations.push(`"${diagnosticPath(path)}" must be an object`)
      return
    }
    const properties = Object.hasOwn(schema, 'properties') ? schema.properties ?? {} : {}
    const required = Object.hasOwn(schema, 'required') ? schema.required ?? [] : []
    for (const key of required) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) {
        violations.push(`missing required property "${propertyPath(path, key)}"`)
      }
    }
    const childViolations = []
    for (const [key, child] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue
      checkValue(child, value[key], propertyPath(path, key), childViolations)
    }
    violations.push(...childViolations)
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) {
          violations.push(`"${propertyPath(path, key)}" is not a declared property (additionalProperties: false)`)
        }
      }
    }
    return
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      violations.push(`"${diagnosticPath(path)}" must be an array`)
      return
    }
    if (schema.items !== undefined) {
      value.forEach((entry, index) => checkValue(schema.items, entry, `${path}[${index}]`, violations))
    }
    return
  }
  switch (schema.type) {
    case 'string':
      violations.push(...(typeof value === 'string'
        ? checkScalarValue(schema, value, path)
        : [`"${diagnosticPath(path)}" must be a string`]))
      return
    case 'number':
      if (typeof value !== 'number') {
        violations.push(`"${diagnosticPath(path)}" must be a number`)
      } else if (!Number.isFinite(value)) {
        violations.push(`"${diagnosticPath(path)}" must be a finite JSON number`)
      } else {
        violations.push(...checkScalarValue(schema, value, path))
      }
      return
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
        violations.push(`"${diagnosticPath(path)}" must be an integer`)
      } else {
        violations.push(...checkScalarValue(schema, value, path))
      }
      return
    case 'boolean':
      violations.push(...(typeof value === 'boolean'
        ? checkScalarValue(schema, value, path)
        : [`"${diagnosticPath(path)}" must be a boolean`]))
      return
    case 'null':
      violations.push(...(value === null
        ? checkScalarValue(schema, value, path)
        : [`"${diagnosticPath(path)}" must be null`]))
      return
    default:
      violations.push(`"${diagnosticPath(path)}" must be a supported schema node`)
  }
}

/**
 * Validate model-generated arguments against one compiled parameter schema.
 * @param {Record<string, unknown>} schema
 * @param {unknown} args
 * @returns {string[]}
 */
function validateAgainst(schema, args) {
  const violations = []
  checkValue(schema, args, '', violations)
  return violations
}

/**
 * Define a tool with the same contract as upstream `defineTool`.
 *
 * Presentation callbacks validate softly and never throw, matching upstream's
 * replay requirement.
 *
 * @param {object} options - same shape as `DefineToolOptions`.
 * @returns {object} a registry-ready ToolDefinition.
 */
export function defineTool(options) {
  const userExecute = options.execute
  const userRender = options.output.render
  const userPresentationMeta = options.output.presentationMeta
  const userIsConcurrencySafe = options.isConcurrencySafe
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${options.name}): timeoutMs must be a positive finite number`)
  }
  const parameters = parameterSchemaToJsonSchema(options.parameters)
  const outputSchema = valueSchemaToJsonSchema(options.output.schema)
  const validate = args => validateAgainst(parameters, args)
  const tool = {
    name: options.name,
    description: options.description,
    ...options.host === undefined ? {} : { host: options.host },
    ...options.guidance === undefined ? {} : { guidance: options.guidance },
    parameters,
    output: {
      schema: outputSchema,
      render: (args, value) => userRender(args, value),
      ...userPresentationMeta === undefined ? {} : { presentationMeta: (args, value) => userPresentationMeta(args, value) },
    },
    ...options.deferLoading === true ? { deferLoading: options.deferLoading } : {},
    ...options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
    async execute(args, exec) {
      const violations = validate(args)
      if (violations.length > 0) throw new LocalToolArgsError(violations)
      return userExecute(args, exec)
    },
  }
  if (options.projectContent !== undefined) tool.projectContent = (exec, result) => options.projectContent(exec, result)
  if (options.finalizeContent !== undefined) tool.finalizeContent = (exec, result) => options.finalizeContent(exec, result)
  if (options.presentCall !== undefined) {
    tool.presentCall = args => (validate(args).length > 0 ? undefined : options.presentCall(args))
  }
  if (options.presentResult !== undefined) {
    tool.presentResult = (args, result) => (validate(args).length > 0 ? undefined : options.presentResult(args, result))
  }
  if (userIsConcurrencySafe !== undefined) {
    tool.isConcurrencySafe = args => (validate(args).length > 0 ? false : userIsConcurrencySafe(args))
  }
  return tool
}

/**
 * The parent route a delegated child falls back to.
 *
 * Verbatim from `dsh-subagent/lib/index.js`: prefer the live request config over
 * the Agent's creation-time options, because the user may have switched routes
 * since.
 * @param {object} parent
 * @returns {Record<string, unknown>}
 */
export function parentAgentOptionsForDelegation(parent) {
  const requestConfig = parent.session.requestHeader()?.config
  if (requestConfig === undefined) return { ...parent.options }
  const {
    provider: _createdProvider,
    model: _createdModel,
    reasoningEffort: _createdReasoningEffort,
    ...createdOptions
  } = parent.options
  return {
    ...createdOptions,
    provider: requestConfig.provider,
    model: requestConfig.model,
    ...requestConfig.reasoningEffort === undefined ? {} : { reasoningEffort: requestConfig.reasoningEffort },
  }
}

/**
 * Delegation depth of one Agent.
 *
 * Verbatim from `dsh-subagent/lib/index.js`.
 * @param {object} agent
 * @returns {number}
 */
export function delegationDepthOf(agent) {
  const runtime = agent.options.subagentDepth
  if (runtime !== undefined && (!Number.isSafeInteger(runtime) || runtime < 0 || Object.is(runtime, -0))) {
    throw new TypeError('agent subagentDepth must be a non-negative safe integer')
  }
  return Math.max(agent.session.header.delegationDepth ?? 0, runtime ?? 0)
}
