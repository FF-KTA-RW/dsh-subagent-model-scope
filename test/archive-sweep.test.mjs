/**
 * Tests for the archive sweep.
 *
 * The sweep has one job with two failure directions, and both are covered here:
 * it must remove the config of exactly the archived Sessions (never a live one),
 * and it must never throw into its caller — archiving a Session is a Workspace
 * concern and a tidy-up that fails must stay silent.
 *
 * `settings.mutate` is the stub seam: the real Host `settings` service projects a
 * volatile Config into a plain form and hands it to `configEditor.edit()`, which
 * a unit test would only be re-asserting. What matters here is which ops reach it.
 */
import assert from 'node:assert/strict'

import { sweepArchivedSessions, watchArchivedSessions } from '../archive-sweep.js'

const checks = []
const check = (name, run) => {
  try {
    run()
    checks.push(`ok - ${name}`)
  } catch (error) {
    checks.push(`not ok - ${name}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
const checkAsync = async (name, run) => {
  try {
    await run()
    checks.push(`ok - ${name}`)
  } catch (error) {
    checks.push(`not ok - ${name}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

/** A ctx whose only service is `settings` (or none, to test the degraded path). */
function settingsCtx(record) {
  return {
    get(name) {
      if (name !== 'settings') return undefined
      if (record === undefined) return undefined
      return {
        async mutate(ns, ops) {
          record.push({ ns, ops })
        },
      }
    },
  }
}

const quiet = () => {}
const NS = 'subagent-model-scope'

const STORED = { s1: [], s2: [{ provider: 'a', model: 'b' }], s3: { disabled: true } }
const ARCHIVED = ['s2', 's3', 's4']

await checkAsync('the sweep removes exactly the archived stored Sessions', async () => {
  const record = []
  const removed = await sweepArchivedSessions(settingsCtx(record), {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: quiet,
  })
  assert.equal(removed, 2)
  assert.equal(record.length, 1)
  assert.equal(record[0].ns, NS)
  assert.deepEqual(record[0].ops, [
    { op: 'unset', path: ['sessions', 's2'] },
    { op: 'unset', path: ['sessions', 's3'] },
  ])
})

await checkAsync('an untouched live Session keeps its config', async () => {
  const record = []
  await sweepArchivedSessions(settingsCtx(record), {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: quiet,
  })
  const paths = record[0].ops.map(op => op.path[1])
  assert.ok(!paths.includes('s1'), 's1 is live and must keep its allowed model list')
})

await checkAsync('nothing is written when no stored Session is archived', async () => {
  const record = []
  const removed = await sweepArchivedSessions(settingsCtx(record), {
    ns: NS,
    archivedSessionIds: () => ['other'],
    storedSessions: () => STORED,
    report: quiet,
  })
  assert.equal(removed, 0)
  assert.deepEqual(record, [])
})

await checkAsync('an empty archive set short-circuits before reading the config', async () => {
  const record = []
  let read = false
  const removed = await sweepArchivedSessions(settingsCtx(record), {
    ns: NS,
    archivedSessionIds: () => [],
    storedSessions: () => { read = true; return STORED },
    report: quiet,
  })
  assert.equal(removed, 0)
  assert.equal(read, false)
  assert.deepEqual(record, [])
})

await checkAsync('a missing settings service reports once and writes nothing', async () => {
  const messages = []
  const removed = await sweepArchivedSessions(settingsCtx(undefined), {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: message => messages.push(message),
  })
  assert.equal(removed, 0)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /settings service is unavailable/)
})

await checkAsync('a throwing archive set is reported, not rethrown', async () => {
  const messages = []
  const removed = await sweepArchivedSessions(settingsCtx([]), {
    ns: NS,
    archivedSessionIds: () => { throw new Error('registry gone') },
    storedSessions: () => STORED,
    report: (message, error) => messages.push(`${message} :: ${String(error)}`),
  })
  assert.equal(removed, 0)
  assert.match(messages[0], /could not read the archive set/)
})

await checkAsync('a failing write is reported, not rethrown', async () => {
  const messages = []
  const ctx = {
    get: () => ({ mutate: async () => { throw new Error('overridden by a home patch') } }),
  }
  const removed = await sweepArchivedSessions(ctx, {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: (message, error) => messages.push(`${message} :: ${String(error)}`),
  })
  assert.equal(removed, 0)
  assert.match(messages[0], /could not clear the config of archived Sessions/)
})

check('the listener sweeps when a Session is archived', () => {
  const record = []
  const listeners = []
  const ctx = {
    get: () => ({
      async mutate(ns, ops) { record.push({ ns, ops }) },
    }),
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {
        const at = listeners.findIndex(row => row.listener === listener)
        if (at >= 0) listeners.splice(at, 1)
      }
    },
  }
  const watcher = watchArchivedSessions(ctx, {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: quiet,
    delayMs: 0,
  })
  const archived = listeners.find(row => row.event === 'workspace/session-archived')
  assert.ok(archived !== undefined, 'the sweep must listen on workspace/session-archived')
  archived.listener({ sessionId: 's2' })
  // delayMs 0 runs synchronously, so the write has already been issued.
  assert.equal(record.length, 1, 'archiving must trigger a write')
  assert.deepEqual(record[0].ops.map(op => op.path[1]), ['s2', 's3'])
  watcher.dispose()
  assert.equal(listeners.length, 0, 'the disposer must unlisten')
})

check('the reconciliation runs once, whichever trigger fires first', () => {
  const record = []
  const listeners = []
  const ctx = {
    get: () => ({ async mutate(ns, ops) { record.push({ ns, ops }) } }),
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
  }
  const watcher = watchArchivedSessions(ctx, {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: quiet,
  })
  const created = listeners.find(row => row.event === 'agent/created')
  const added = listeners.find(row => row.event === 'api-session/added')
  assert.ok(created !== undefined, 'a startup reconciliation needs a turn outside HMR')
  assert.ok(added !== undefined, 'a Session added without a new Agent must reconcile too')
  assert.deepEqual(record, [], 'activation alone must not write: it runs inside runExclusive')
  added.listener({})
  assert.equal(record.length, 1)
  created.listener({})
  assert.equal(record.length, 1, 'the reconciliation is one-shot across every trigger')
  watcher.dispose()
})

check('activation does not schedule a write of its own', () => {
  const record = []
  const ctx = {
    get: () => ({ async mutate(ns, ops) { record.push({ ns, ops }) } }),
    on: () => () => {},
  }
  watchArchivedSessions(ctx, {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: quiet,
  })
  const startedAt = Date.now()
  while (Date.now() - startedAt < 60) { /* keep the loop alive past any timer */ }
  assert.deepEqual(record, [], 'mounting a reload inside runExclusive must not attempt the write')
})

check('the disposer stops a pending delayed sweep', () => {
  const record = []
  const ctx = {
    get: () => ({ async mutate(ns, ops) { record.push({ ns, ops }) } }),
    on: () => () => {},
  }
  const watcher = watchArchivedSessions(ctx, {
    ns: NS,
    archivedSessionIds: () => ARCHIVED,
    storedSessions: () => STORED,
    report: quiet,
    delayMs: 50,
  })
  watcher.sweep()
  watcher.dispose()
  const startedAt = Date.now()
  while (Date.now() - startedAt < 90) { /* keep the loop alive past the timer */ }
  assert.deepEqual(record, [])
})

console.log(checks.join('\n'))
console.log(`\n${checks.length} assertions passed`)
