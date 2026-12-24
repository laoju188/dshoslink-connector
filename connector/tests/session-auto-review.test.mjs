import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, readdir, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'

const dist = process.env.DSHOS_TEST_AUTO_DIST
const {createAutoReviewStatusSource, handleSessionAutoReview, SESSION_AUTO_REVIEW_PATH} = await import(dist
  ? pathToFileURL(join(dist, 'session-auto-review.js')).href : '../dist/session-auto-review.js')
const legacy = process.env.DSHOS_TEST_AUTO_LEGACY === '1'
const oldOffer = process.env.DSHOS_TEST_AUTO_CAPACITY_OFFER_BUG === '1'

test('exit revision follows the exact live grant while entry stays bound to the latest session event', {skip: legacy || oldOffer}, () => {
  const session = {header: {id: 'a', createdAt: 1}, snapshotEvents: () => [{seq}]}
  let seq = 1
  let review = {owns: false, ready: true, revision: 'shared-1', activation: undefined}
  let policy = 'workspace-write'
  const services = {
    workspaceRegistry: {list: () => [{id: 'workspace', sessionIds: ['a']}]},
    sessions: {get: () => session},
    permissionPresets: {current: () => policy},
    sandboxPolicy: {resolve: () => ({mode: policy})},
    approval: {effectivePolicy: () => 'ask'},
    agents: {get: () => ({session, model: {current: () => ({provider: 'fixture', model: 'fixture'})}})},
    dshosAutoReview: {state: () => review},
  }
  const read = () => createAutoReviewStatusSource({get: key => services[key]})('a').revision
  const entry = read()
  seq++
  assert.notEqual(read(), entry)
  review = {...review, owns: true, activation: randomUUID()}
  const exit = read()
  assert.notEqual(exit, entry)
  seq++
  review.revision = 'shared-2'
  assert.equal(read(), exit)
  policy = 'read-only'
  assert.notEqual(read(), exit)
  policy = 'workspace-write'
  review.owns = false
  assert.notEqual(read(), exit)
  review = {...review, owns: true, activation: randomUUID()}
  assert.notEqual(read(), exit)
  const next = read()
  session.header.createdAt++
  assert.notEqual(read(), next)
})

async function fixture(size) {
  const directory = await mkdtemp(join(process.env.DSHOS_NEXT_MODULE_TEST_DIR ?? tmpdir(), 'auto-receipts-'))
  const db = new DatabaseSync(join(directory, 'session-auto-review-v1.sqlite'))
  db.exec(`PRAGMA user_version=1; CREATE TABLE operation (
    owner TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL, fingerprint TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('applied','rejected','unknown')), PRIMARY KEY(owner,id)) STRICT; BEGIN IMMEDIATE`)
  const seed = db.prepare("INSERT INTO operation VALUES('historical',?,'old-session','fingerprint','unknown')")
  for (let i = 0; i < size; i++) seed.run('old-' + i)
  db.exec('COMMIT')
  const sessions = new Map()
  const calls = {enter: 0, leave: 0}
  const lifetime = new AbortController()
  let active = true, paired = 'binding'
  function register(id, mode = 'manual') {
    const state = {instance: randomUUID(), revision: randomUUID(), mode, activation: mode === 'auto' ? randomUUID() : undefined}
    sessions.set(id, state)
    return state
  }
  register('a')
  register('b')
  const deps = {
    directory,
    async loadIdentity() {
      const owner = paired
      return {identity: {pairingId: owner, accountBindingId: 'account', computerId: 'computer'},
        assertCurrent() { assert.ok(active && paired === owner) }}
    },
    source(id) {
      const state = sessions.get(id)
      if (!state) return
      return {...state, reason: 'ready', provider: 'fixture', model: 'fixture',
        enter: state.mode === 'manual' ? () => {
          calls.enter++
          Object.assign(state, {mode: 'auto', revision: randomUUID(), activation: randomUUID()})
          return true
        } : undefined,
        leave: state.mode === 'auto' ? () => {
          calls.leave++
          if (state.refuse) return false
          Object.assign(state, {mode: 'manual', revision: randomUUID(), activation: undefined})
          return true
        } : undefined}
    },
  }
  const authorizer = {
    authorizePairing() { return active ? {pairingId: paired, mobilePublicKeyRaw: 'fixture-key'} : undefined },
    captureAutoReviewAuthority() { return {signal: lifetime.signal, current: () => active} },
  }
  const send = async (sessionId, data) => {
    const response = await handleSessionAutoReview({
      method: 'POST', path: SESSION_AUTO_REVIEW_PATH, contentType: 'application/json',
      authorization: 'test', connectionGeneration: 'current',
      body: Buffer.from(JSON.stringify({type: 'session-auto-review', protocolVersion: 1, sessionId, ...data})),
    }, authorizer, deps, 'route', 'lan')
    return {http: response.status, ...(response.body ? JSON.parse(response.body) : {})}
  }
  const read = id => send(id, {action: 'read'})
  const set = (id, data) => send(id, {action: 'set', ...data})
  const query = (id, {operationId}) => send(id, {action: 'query', operationId})
  const stop = async id => ({operationId: randomUUID(), target: 'manual', revision: (await read(id)).revision})
  const enter = async id => {
    const {revision, confirmation} = await read(id)
    const intent = {operationId: randomUUID(), target: 'auto', revision, confirmation}
    return {intent, result: await set(id, intent)}
  }
  const count = () => db.prepare('SELECT count(*) AS n FROM operation').get().n
  return {db, register, read, set, query, stop, enter, calls, count, rebind(next) { paired = next }, revoke() { active = false }}
}

test('last ordinary receipt enables and an exact exit can be queried past capacity', async t => {
  const f = await fixture(19999)
  t.after(() => f.db.close())
  const previous = await f.read('b')
  assert.equal(previous.available, true)
  const {intent, result} = await f.enter('a')
  assert.equal(result.outcome, 'applied')
  assert.equal(result.mode, 'auto')
  assert.equal(f.count(), 20000)
  const stop = await f.stop('a'), closed = await f.set('a', stop)
  if (legacy) {
    assert.equal(closed.http, 503)
    assert.equal((await f.query('a', stop)).outcome, 'unknown')
    assert.equal((await f.read('a')).mode, 'auto')
    assert.equal(f.calls.leave, 0)
    t.diagnostic('lab.3: last opening applied, close HTTP 503 and query unknown, leave calls 0')
    return
  }
  assert.equal(closed.mode, 'manual')
  assert.equal(closed.outcome, 'applied')
  assert.equal((await f.query('a', intent)).outcome, 'applied')
  assert.equal((await f.query('a', stop)).outcome, 'applied')
  assert.equal((await f.set('a', stop)).outcome, 'applied')
  assert.equal((await f.set('a', {...stop, revision: closed.revision})).http, 409)
  assert.equal(f.count(), 20001)
  const offer = await f.read('b')
  assert.equal(offer.available, oldOffer)
  assert.equal(typeof offer.confirmation === 'string', oldOffer)
  if (!oldOffer) assert.equal(offer.reason, 'unavailable')
  t.diagnostic('full ledger available=' + offer.available + ', confirmation=' + (typeof offer.confirmation === 'string'))
  const late = {target: 'auto', operationId: randomUUID(), revision: previous.revision, confirmation: previous.confirmation}
  assert.equal((await f.set('b', late)).http, 503)
  assert.equal((await f.query('b', late)).outcome, 'unknown')
  assert.equal((await f.set('a', await f.stop('a'))).http, 503)
  f.rebind('new')
  assert.equal((await f.query('a', stop)).outcome, 'unknown')
  f.revoke()
  assert.equal((await f.query('a', stop)).http, 401)
  assert.deepEqual(f.calls, {enter: 1, leave: 1})
  t.diagnostic('local candidate: close applied and read back as manual, one leave call, one additional receipt')
})

test('a full legacy file admits one valid exit per live grant', {skip: legacy}, async t => {
  const f = await fixture(20000)
  t.after(() => f.db.close())
  const a = f.register('a', 'auto')
  f.register('b', 'auto')
  const stopA = await f.stop('a'), stopB = await f.stop('b')
  assert.equal((await f.set('a', {...stopA, revision: 'old-revision'})).http, 503)
  assert.equal((await f.query('a', stopA)).outcome, 'unknown')
  assert.equal((await f.set('b', stopA)).http, 503)
  a.refuse = true
  assert.equal((await f.set('a', stopA)).outcome, 'rejected')
  assert.equal((await f.query('a', stopA)).outcome, 'rejected')
  a.refuse = false
  assert.equal((await f.set('a', await f.stop('a'))).http, 503)
  assert.equal((await f.read('a')).mode, 'manual')
  assert.equal((await f.set('b', stopB)).mode, 'manual')
  assert.equal(f.count(), 20002)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM capacity_exit').get().n, 2)
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version, 1)
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('failed finalization remains unknown after the grant has been revoked', {skip: legacy}, async t => {
  const f = await fixture(20000)
  t.after(() => f.db.close())
  f.register('a', 'auto')
  f.db.exec("CREATE TRIGGER fault BEFORE UPDATE ON operation BEGIN SELECT RAISE(IGNORE); END")
  const stop = await f.stop('a')
  assert.equal((await f.set('a', stop)).http, 503)
  assert.equal((await f.read('a')).mode, 'manual')
  assert.equal((await f.query('a', stop)).outcome, 'unknown')
  assert.equal((await f.set('a', stop)).outcome, 'unknown')
  assert.equal(f.calls.leave, 1)
})

test('failed reservation stops the exact grant, keeps the result unknown and cannot affect a new instance', {skip: legacy}, async t => {
  const f = await fixture(20000)
  t.after(() => f.db.close())
  f.register('a', 'auto')
  f.db.exec("CREATE TRIGGER fault BEFORE INSERT ON operation BEGIN SELECT RAISE(IGNORE); END")
  const stop = await f.stop('a')
  assert.equal((await f.set('a', stop)).http, 503)
  assert.equal((await f.read('a')).mode, 'manual')
  assert.equal((await f.query('a', stop)).outcome, 'unknown')
  assert.equal(f.count(), 20000)
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='capacity_exit'").get(), undefined)
  f.register('a', 'auto')
  assert.equal((await f.set('a', stop)).http, 503)
  assert.equal((await f.read('a')).mode, 'auto')
  assert.equal(f.calls.leave, 1)
})

async function storedFixture(t) {
  const directory = await mkdtemp(join(process.env.DSHOS_NEXT_MODULE_TEST_DIR ?? tmpdir(), 'auto-stored-'))
  await writeFile(join(directory, 'package.json'), JSON.stringify({name: '@deepseek-ai/dsh-desktop-host', version: '0.2.2-rc.5'}))
  const entry = process.argv[1]
  process.argv[1] = join(directory, 'lib', 'index.js')
  t.after(() => { process.argv[1] = entry })
  const abort = new AbortController()
  const work = {id: 'workspace', path: directory, sessionIds: ['a']}
  const session = {header: {id: 'a', createdAt: 1, cwd: directory}}
  const state = {owner: 'binding', valid: true, inspections: 0, work, session, abort, directory,
    preset: 'read-only', sandbox: 'read-only', approval: 'ask', memberships: [work], archived: []}
  const services = {
    workspaceRegistry: {list: () => state.memberships, archivedSessionIds: state.archived},
    sessions: {get: () => state.live},
    permissionPresets: {current: () => state.preset},
    sandboxPolicy: {resolve: () => ({mode: state.sandbox})},
    approval: {effectivePolicy: () => state.approval},
    sessionQuery: {async inspectSession(id, read, signal) {
      state.inspections++
      assert.equal(id, 'a')
      assert.equal(signal, abort.signal)
      if (state.error) throw state.error
      const result = read(session)
      await state.afterRead?.()
      return result
    }},
  }
  const deps = {
    directory,
    source: createAutoReviewStatusSource({get: key => {
      if (key === 'agents' || key === 'dshosAutoReview') assert.ok(state.live)
      return services[key]
    }}),
    async loadIdentity() {
      const pairingId = state.owner
      return {identity: {pairingId, accountBindingId: 'account', computerId: 'computer'},
        assertCurrent() { assert.ok(state.valid) }}
    },
  }
  const authorizer = {
    authorizePairing: () => state.owner && {pairingId: state.owner, mobilePublicKeyRaw: 'key'},
    captureAutoReviewAuthority: () => ({signal: abort.signal, current: () => true}),
  }
  const send = (data = {action: 'read'}) => handleSessionAutoReview({
    method: 'POST', path: SESSION_AUTO_REVIEW_PATH, contentType: 'application/json',
    authorization: 'test', connectionGeneration: 'generation', signal: abort.signal,
    body: Buffer.from(JSON.stringify({type: 'session-auto-review', protocolVersion: 1, sessionId: 'a', ...data})),
  }, authorizer, deps, 'route', 'lan')
  return Object.assign(state, {send, services})
}

test('cold reads report only known restricted policy, never issue grants or accept changes', async t => {
  const f = await storedFixture(t)
  for (const [preset, sandbox, approval, expected] of [
    ['read-only', 'read-only', 'ask', 'manual'], ['workspace-write', 'workspace-write', 'ask', 'manual'],
    ['read-only', 'workspace-write', 'ask', 'other'], ['auto', 'read-only', 'ask', 'other'],
    ['full-access', 'full-access', 'ask', 'other'], ['read-only', 'read-only', 'never', 'other'],
    [undefined, 'read-only', 'ask', 'unknown'],
  ]) {
    Object.assign(f, {preset, sandbox, approval})
    const response = await f.send()
    assert.equal(response.status, 200)
    assert.equal(response.canDeliver(), true)
    const body = JSON.parse(response.body)
    assert.equal(body.mode, expected)
    assert.equal(body.available, false)
    for (const key of ['confirmation', 'validForMs', 'model', 'provider']) assert.ok(!(key in body))
    const count = f.inspections
    for (const target of ['manual', 'auto']) {
      const result = await f.send({action: 'set', target, operationId: randomUUID(), revision: body.revision,
        ...(target === 'auto' ? {confirmation: randomUUID()} : {})})
      assert.equal(result.status, 403)
    }
    assert.equal(f.inspections, count)
  }
  assert.deepEqual(await readdir(f.directory), ['package.json'])
})

test('cold inspection requires a trusted binding, a supported host and one active workspace', async t => {
  const f = await storedFixture(t)
  f.owner = undefined
  assert.equal((await f.send()).status, 401)
  f.owner = 'binding'
  for (const memberships of [[], [f.work, {...f.work, id: 'duplicate'}], [{...f.work, path: undefined}]]) {
    f.memberships = memberships
    assert.equal((await f.send()).status, 403)
  }
  f.memberships = [f.work]
  f.archived.push('a')
  assert.equal((await f.send()).status, 403)
  f.archived.pop()
  process.argv[1] = join(f.directory, 'unrecognized.js')
  assert.equal((await f.send()).status, 403)
  assert.equal(f.inspections, 0)
})

test('cold inspection rejects foreign, nested or absent sessions and distinguishes storage failure', async t => {
  const f = await storedFixture(t)
  const original = f.session.header
  for (const change of [{id: 'b'}, {origin: 'subagent'}, {cwd: 'other'}, {createdAt: NaN}]) {
    f.session.header = {...original, ...change}
    assert.equal((await f.send()).status, 403)
  }
  f.session.header = original
  f.error = {code: 'SESSION_QUERY_SESSION_NOT_FOUND'}
  assert.equal((await f.send()).status, 403)
  f.error = new Error('storage unavailable')
  assert.equal((await f.send()).status, 503)
  f.services.sessionQuery = undefined
  assert.equal((await f.send()).status, 403)
})

for (const [name, invalidate, status] of [
  ['binding changed', f => { f.owner = 'new' }, 401],
  ['identity revoked', f => { f.valid = false }, 401],
  ['request cancelled', f => f.abort.abort(), 401],
  ['workspace changed', f => { f.work.id = 'new' }, 403],
  ['workspace moved', f => { f.work.path = 'other' }, 403],
  ['session archived', f => f.archived.push('a'), 403],
  ['session loaded', f => { f.live = f.session }, 403],
]) {
  test('cold response rechecks after inspection and at delivery: ' + name, async t => {
    const f = await storedFixture(t)
    const first = await f.send()
    assert.equal(first.canDeliver(), true)
    f.afterRead = () => invalidate(f)
    assert.equal((await f.send()).status, status)
    assert.equal(first.canDeliver(), false)
  })
}

test('cold query matches only the original paired owner and exact session instance', async t => {
  const f = await storedFixture(t)
  f.live = {...f.session, snapshotEvents: () => []}
  const {revision} = JSON.parse((await f.send()).body)
  const operationId = randomUUID()
  const applied = await f.send({action: 'set', operationId, target: 'manual', revision})
  assert.equal(JSON.parse(applied.body).outcome, 'applied')
  f.live = undefined
  const query = async () => JSON.parse((await f.send({action: 'query', operationId})).body).outcome
  assert.equal(await query(), 'applied')
  f.owner = 'other'
  assert.equal(await query(), 'unknown')
  f.owner = 'binding'
  f.session.header.createdAt++
  assert.equal(await query(), 'unknown')
})

async function observedFixture(t, version) {
  const f = await storedFixture(t)
  await writeFile(join(f.directory, 'package.json'), JSON.stringify({name: '@deepseek-ai/dsh-desktop-host', version}))
  const row = { registered: true, error: false, stateVersion: 2, seq: 9 }
  const projections = { asOfSeq: 10, meta: { permissions: row }, values: {permissions: { currentValue: 'read-only' }} }
  const lease = { source: 'prepared', header: f.session.header, projections, cursor: 10,
    [Symbol.dispose]() { f.releases++ } }
  Object.assign(f, {lease, projections, row, releases: 0})
  f.services.sessionQuery = { async observeSession(id, options) {
    assert.equal(id, 'a')
    assert.equal(options.signal, f.abort.signal)
    f.inspections++
    await f.beforeReturn?.()
    return lease
  }}
  f.services.permissionPresets = {resolve(name) {
    assert.equal(name, projections.values.permissions.currentValue)
    return {sandbox: f.sandbox, approval: f.approval}
  }}
  return f
}

for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) test(`${version} stored observations use the host permission view and always release without granting control`, async t => {
  const f = await observedFixture(t, version)
  for (const [preset, sandbox, approval, mode] of [
    ['read-only', 'read-only', 'ask', 'manual'], ['workspace-write', 'workspace-write', 'ask', 'manual'],
    ['read-only', 'workspace-write', 'ask', 'other'], ['read-only', 'read-only', 'never', 'other'],
    ['custom', 'read-only', 'ask', 'other'], ['auto', 'read-only', 'ask', 'other'],
  ]) {
    f.projections.values.permissions.currentValue = preset
    Object.assign(f, {sandbox, approval})
    const res = await f.send()
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.mode, mode)
    assert.equal(body.available, false)
    assert.equal(body.confirmation, undefined)
    assert.equal(f.inspections, f.releases)
    const count = f.inspections
    const denied = await f.send({action:'set',target:'manual',operationId:randomUUID(),revision:body.revision})
    assert.equal(denied.status,403)
    assert.equal(count,f.inspections)
  }
})
for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) test(`${version} stored permission projections fail closed when absent, stale or uncertain`, async t => {
  const f = await observedFixture(t, version)
  for (const modify of [() => { f.row.error = true }, () => { f.row.error = false; f.row.registered = false },
    () => { f.row.registered = true; f.projections.asOfSeq-- }, () => { f.projections.asOfSeq++; delete f.projections.values.permissions }]) {
    modify()
    const res = await f.send()
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.body).mode, 'unknown')
    assert.equal(f.inspections, f.releases)
  }
})
for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) test(`${version} rejects a live transition, changed directory and cancellation while awaiting the observation`, async t => {
  const f = await observedFixture(t, version)
  f.lease.source = 'live'
  assert.equal((await f.send()).status,403)
  f.lease.source = 'prepared'
  f.beforeReturn = () => { f.work.path += '-changed' }
  assert.equal((await f.send()).status,403)
  f.work.path=f.directory
  f.beforeReturn = () => { f.abort.abort() }
  assert.equal((await f.send()).status,401)
  assert.equal(f.releases,3)
})
