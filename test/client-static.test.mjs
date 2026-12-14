/**
 * Static contract for the DSH 0.3.0 Client catalog lookup.
 * 0.3.0 moved the model catalog from remote.session.modelCatalog() to
 * remote.models.catalog(). client.js runs in the browser via __ModuleLoader__,
 * so this pins the call path without a DOM harness.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

assert.match(source, /resolve\('remote\.models'\)/)
assert.match(source, /\.catalog\(/)
assert.doesNotMatch(source, /remote\.session\.modelCatalog/)
assert.doesNotMatch(source, /session\.modelCatalog\(/)
assert.doesNotMatch(source, /remote\.session[^\n]*catalog/i)
console.log('client catalog contract ok')
