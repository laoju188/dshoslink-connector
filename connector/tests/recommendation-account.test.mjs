import assert from 'node:assert/strict'
import test from 'node:test'
import { HostRecommendation } from '../dist/recommendation-host.js'
import { RecommendationFlow } from '../dist/recommendation-flow.js'
import { ProfileRecommendationSettings } from '../dist/recommendation-settings.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('subscription failures stay visible during retries, then recover when service returns', async t => {
  let now = 100, starts = 0
  t.mock.method(performance, 'now', () => now)
  const f = setup(t, { userId: 'ready' })
  const healthy = f.account.watch
  f.account.watch = async function * () { starts++; throw Error('not ready') }
  assert.equal(f.view().status, 'idle')
  await tick()
  for (let i = 0; i < 6; ++i) {
    now += 4000
    assert.equal(f.view().status, 'account')
    await tick()
  }
  assert.equal(starts, 3)
  f.account.watch = healthy
  now += 12_000
  f.view(); await tick()
  assert.equal(f.view().status, 'idle')
  assert.equal(f.calls.length, 0)
})

test('a click from a previous login, view or attempt cannot refresh the current profile', async t => {
  const f = setup(t)
  f.view(); await tick()
  const first = f.view().refreshId
  assert.ok(first)
  f.update(undefined, 'credential-stored', 'credentials-changed'); await tick()
  const latest = f.view().refreshId
  assert.ok(latest && first !== latest)
  f.view('a','refresh-account', first)
  f.view('b','refresh-account', latest)
  assert.equal(f.calls.length, 0)
  f.view('a','refresh-account', latest); await tick()
  f.view('a','refresh-account', latest); await tick()
  assert.equal(f.calls.length, 1)
})

test('late clicks are inert on immediate storage or service change even before the async watch emits', async t => {
  for (const event of ['credentials/record-updated', 'credentials', 'llm', 'deepseekAccount']) {
    const f = setup(t)
    f.view(); await tick()
    const old = f.view().refreshId
    assert.ok(old)
    if (event === 'credentials/record-updated') f.events.get(event)()
    else f.events.get('internal/service')(event)
    f.view('a','refresh-account',old); await tick()
    assert.equal(f.calls.length,0)
    f.view(); await tick()
    assert.notEqual(f.view().refreshId,old)
  }
})

test('only a current desktop may submit the same valid profile refresh request', async t => {
  const store = new ProfileRecommendationSettings('unused', {})
  const opened = t.mock.method(store, 'settingsStore', async () => ({
    budget: { settings: () => ({ enabled: true }) }, profileKey: 'isolated',
  }))
  try {
    const body = JSON.stringify({ protocolVersion: 1, action: 'refresh-account', sessionId: 'a',
      viewId: Buffer.alloc(16, 1).toString('base64url'), refreshId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' })
    assert.equal((await store.handle(body, { ownerScope: 'mobile', isCurrent: () => true })).status, 400)
    assert.equal((await store.handle(body, { ownerScope: 'desktop', isCurrent: () => false, desktopRecovery: true })).status, 401)
    assert.equal(opened.mock.callCount(), 0)
    assert.equal((await store.handle(body, { ownerScope: 'desktop', isCurrent: () => true, desktopRecovery: true })).status, 200)
    assert.equal(opened.mock.callCount(), 1)
  } finally { store.close() }
})

function setup(t, options = {}) {
  const events = new Map(), calls = [], streams = new Set()
  let userId = options.userId, state = options.state ?? 'credential-stored'
  const account = {
    async *watch(signal, includeIdentity) {
      assert.equal(includeIdentity, true)
      let next = Promise.withResolvers()
      const emit = type => next.resolve({ type, state: { status: state } })
      streams.add(emit)
      signal.addEventListener('abort', () => next.resolve(null), { once: true })
      try {
        yield { type: 'snapshot', state: { status: state } }
        while (!signal.aborted) {
          const event = await next.promise
          next = Promise.withResolvers()
          if (!event) return
          yield event
        }
      } finally { streams.delete(emit) }
    },
    async getDeviceIdentity() { return { userId, deviceId: 'not-an-account' } },
    async getProfile(client) {
      calls.push(client)
      return options.onProfile ? options.onProfile(calls.length, id => { userId = id }) : { status: 'failed' }
    },
  }
  const services = {
    deepseekAccount: account, llm: { prepareCall() { throw Error('unexpected model call') } },
    agents: { get: () => ({ model: { current: () => ({ provider: 'deepseek-account', model: 'test' }) } }) },
    sessions: { get: id => ({ id, header: { createdAt: 15 } }) },
    workspaceRegistry: { list: () => [{ id: 'w', sessionIds: ['a', 'b'] }] },
  }
  const host = new HostRecommendation({ get: name => services[name], on(name, fn) {
    events.set(name, fn); return () => events.delete(name)
  } }, undefined, options.version ?? '0.3.0-rc.2')
  const budget = { settings: () => ({ enabled: true, revision: 1 }), isEnabled: () => true, limitReached: () => false }
  host.attach(new RecommendationFlow(budget), budget)
  const view = (id = 'a', action = 'view', refreshId) => {
    const request = (action, refreshId) => host.view({ sessionId: id, viewId: id, action, refreshId }, 'fixture', () => true, id === 'b')
    if (action === 'refresh-account' && refreshId === undefined) {
      const v = request('view')
      if (!v.refreshId) return v
      refreshId = v.refreshId
    }
    return request(action, refreshId)
  }
  t.after(async () => { host.close(); await tick(); assert.equal(streams.size, 0) })
  return { host, events, services, account, calls, view, update(id, status, type = 'snapshot') {
    userId = id; state = status; for (const emit of streams) emit(type)
  } }
}

for (const version of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) test(version + ' refresh recovers the official identity for desktop and phone together', async t => {
  const f = setup(t, { version, onProfile(n, set) { set('current'); return { status: 'ready' } } })
  f.view(); f.view('b'); await tick()
  assert.equal(f.calls.length, 0)
  assert.equal(f.view('b', 'refresh-account', f.view().refreshId).accountRecovery, undefined)
  assert.equal(f.calls.length, 0)
  assert.equal(f.view().accountRecovery, 'refresh')
  assert.equal(f.view('a', 'refresh-account').accountRecovery, 'pending')
  await tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].version, version)
  assert.equal(typeof f.calls[0].locale, 'string')
  assert.equal(typeof f.calls[0].timezoneOffsetSeconds, 'number')
  assert.equal(f.view().status, 'idle')
  assert.equal(f.view('b').status, 'idle')
})

test('a failed read only retries by explicit demand after cooldown, never for departed views', async t => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const f = setup(t, { onProfile(n, set) { if (n === 1) throw Error('temporary'); set('current'); return { status: 'ready' } } })
  f.view(); await tick()
  f.view('a','refresh-account'); await tick()
  for (let i = 0; i < 20; ++i) assert.equal(f.view('a','refresh-account').accountRecovery, 'cooldown')
  assert.equal(f.calls.length, 1)
  f.view('a', 'leave')
  now += 300_000
  f.view('a', 'validate'); f.view('a','refresh-account','old'); await tick()
  assert.equal(f.calls.length, 1)
  f.view('b'); await tick()
  assert.equal(f.calls.length, 1)
  f.view('a'); await tick()
  f.view('a','refresh-account'); await tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.view('b').status, 'idle')
})

test('no profile query for a valid ID, a signed-out account, unsupported runtime or missing view', async t => {
  for (const opts of [{ userId: 'known' }, { state: 'signed-out' }, { version: 'UNAVAILABLE' }]) {
    const f = setup(t, opts)
    f.view(); await tick()
    f.view('a','refresh-account'); await tick()
    assert.equal(f.calls.length, 0)
    assert.equal(f.view().status, opts.userId ? 'idle' : 'account')
  }
  const f = setup(t)
  f.view('a','validate'); f.view('a','refresh-account','random'); await tick()
  assert.equal(f.calls.length, 0)
})

test('profile payload alone never authorizes recommendations, and late identities can recover', async t => {
  const f = setup(t, { onProfile: () => ({ status: 'ready', value: { id: 'do-not-use' } }) })
  f.view(); await tick()
  f.view('a','refresh-account'); await tick()
  assert.equal(f.view().status, 'account')
  assert.equal(f.calls.length, 1)
  f.update('known', 'credential-stored'); await tick()
  assert.equal(f.view().status, 'idle')
  f.update(undefined, 'signed-out','credentials-changed'); await tick()
  assert.equal(f.view().status, 'account')
})

test('an old profile read cannot revive an account after sign-out or service replacement', async t => {
  for (const action of ['logout','replace','close']) {
    const gate = Promise.withResolvers()
    const f = setup(t, { onProfile: () => gate.promise })
    f.view(); await tick()
    f.view('a','refresh-account'); await tick()
    assert.equal(f.calls.length, 1)
    for (let i=0; i<10; i++) f.view('a','refresh-account')
    assert.equal(f.calls.length, 1)
    if (action === 'logout') f.update(undefined, 'signed-out','credentials-changed')
    if (action === 'replace') f.services.deepseekAccount = { ...f.account, getProfile: undefined, getDeviceIdentity: async () => ({}) }
    if (action === 'close') f.host.close()
    await tick()
    f.account.getDeviceIdentity = async () => ({ userId: 'late' })
    gate.resolve({ status: 'ready' }); await tick()
    if (action !== 'close') { f.view(); await tick(); assert.equal(f.view().status, 'account') }
    assert.equal(f.calls.length, 1)
  }
})

test('a late read after sign-out cannot write back and the same service can be subscribed again', async t => {
  const f = setup(t)
  const pending = Promise.withResolvers()
  f.account.getDeviceIdentity = () => pending.promise
  f.view(); await tick()
  f.events.get('deepseek-account/signed-out')()
  pending.resolve({ userId: 'old' }); await tick()
  assert.equal(f.view('a','validate').status, 'account')
  f.account.getDeviceIdentity = async () => ({ userId: 'new' })
  f.view(); await tick()
  assert.equal(f.view().status, 'idle')
  f.events.get('internal/service')('deepseekAccount')
  f.account.getDeviceIdentity = async () => ({})
  f.view(); await tick()
  assert.equal(f.view().status, 'account')
})

test('local identity is rechecked even when the host misses the next notification', async t => {
  let now = 200
  t.mock.method(performance, 'now', () => now)
  const f = setup(t, { userId: '   ' })
  f.view(); await tick()
  assert.equal(f.view().status, 'account')
  f.account.getDeviceIdentity = async () => ({ userId: 'ready' })
  now += 15_000
  f.view(); await tick()
  assert.equal(f.view().status, 'idle')
  assert.equal(f.calls.length, 0)
})
