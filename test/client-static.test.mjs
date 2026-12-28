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
// DSH 0.4: the associated service key is colon-separated; keep the 0.3 dotted form as fallback.
assert.match(source, /resolve\('remote:models'\)/)
assert.match(source, /resolve\('remote:models'\) \?\? resolve\('remote\.models'\)/)

// DSH 0.4: Workspace membership is Workspace.sessionIds; the old cwd match is only a fallback.
assert.match(source, /const workspaceOfSession\s*=\s*\(workspaces, session\) =>/)
assert.match(source, /workspace\.sessionIds\.includes\(session\.id\)/)
assert.equal((source.match(/samePath\(workspace\.path, session\.cwd\)/g) ?? []).length, 1)
assert.ok(source.indexOf('workspace.sessionIds.includes(session.id)') < source.indexOf('samePath(workspace.path, session.cwd)'))
assert.ok(source.includes('const owner = workspaceOfSession(workspaces, session)'))
assert.ok(source.includes('workspaceOfSession(workspaces, selectedSession)?.workspaceId'))

// Behavior check of the extracted pure helper: 0.4 WorkspaceView.path is only the
// default folder and not ownership; the old path fallback applies only to 0.3 views
// (which have no defaultEnvironmentId).
const start = source.indexOf('    const samePath = ')
const end = source.indexOf('    // ---------------------------------------------------------------- styles', start)
assert.ok(start >= 0 && end > start, 'samePath / workspaceOfSession block must be extractable')
const { workspaceOfSession } = new Function(source.slice(start, end) + '\nreturn { workspaceOfSession }')()
const view04 = { workspaceId: 'ws-04', title: 'W', path: 'C:/work/A', defaultEnvironmentId: 'env-04', sessionIds: ['in-workspace'] }
assert.equal(workspaceOfSession([view04], { id: 'in-workspace', cwd: 'C:/elsewhere' })?.workspaceId, 'ws-04')
assert.equal(workspaceOfSession([view04], { id: 'unowned', cwd: 'C:/work/A' }), undefined)
const view03 = { workspaceId: 'ws-03', title: 'W', path: 'C:/work/A', sessionIds: ['someone-else'] }
assert.equal(workspaceOfSession([view03], { id: 'old-session', cwd: 'C:/work/A' })?.workspaceId, 'ws-03')
console.log('client catalog contract ok')
