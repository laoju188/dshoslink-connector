import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { Dsh015Api } from '../src/dsh015-api.js'
import { SessionQuestionMonitor } from '../src/session-question.js'
import { SessionApprovalMonitor } from '../src/session-approval.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const consent = (app: boolean) => {
  const approve = 'Allow for this session', reject = 'Deny'
  const question = app ? 'Allow computer use to launch if needed, read, capture, and control Notes?'
    : 'Allow the agent to directly control your keyboard and mouse?'
  return { id: app ? 'cua-app-access' : 'cua-system-input', question, detail: 'Scope',
    options: [{ label: approve }, { label: reject }], intent: { kind: 'approval', approve, reject,
      ...(app ? { subject: { name: 'Notes' } } : {}), display: { detail: { en: 'Scope' } } } }
}

async function carrier(version = '0.3.0-rc.3', watch: 'normal' | 'held' | 'lost' = 'normal') {
  const ctx = new Context()
  const api = new Dsh015Api(ctx, version)
  const input: unknown[] = []
  let wake = () => {}
  const push = (frame: unknown) => { input.push(frame); wake() }
  const agent = { id: 's' }
  const peer = { signal: new AbortController().signal, dispose: async () => {} }
  const sent: { eventId: string; outcome: unknown }[] = []
  const observed: { id: string; signal: AbortSignal }[] = []
  const changed: string[] = []
  let holds = 0
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  ctx.provide('agents', { get(id: string) { return id === agent.id ? agent : undefined } })
  ctx.provide('userQuestions', {
    holdTimeout() { holds++ },
    async *watchTimeout(owner: unknown, id: string, signal: AbortSignal) {
      assert.equal(owner, agent)
      observed.push({ id, signal })
      if (watch === 'held') { yield { held: true }; return }
      yield { remainingMs: 7500 }
      await held
      if (watch === 'lost') throw new Error('observer disconnected')
      yield { held: true }
    },
  })
  ctx.provide('typertGateway', { wireStream: {
    async *open(name: string, _payload: unknown, uplink: AsyncIterable<unknown>, identity: unknown, signal: AbortSignal) {
      assert.equal(name, '$events')
      assert.equal(identity, peer)
      assert.equal((await uplink[Symbol.asyncIterator]().next()).done, true)
      signal.addEventListener('abort', () => wake(), { once: true })
      yield { type: 'ready', clientId: 'bridge' }
      while (!signal.aborted) {
        if (input.length) yield input.shift()
        else await new Promise<void>(resolve => { wake = resolve })
      }
    },
  } })
  ctx.provide('connection', {
    createPeer(spec: unknown) {
      assert.deepEqual(spec, { principal: { kind: 'owner' }, interactions: 'answer' })
      return peer
    },
    createSharedFetchHandler() {
      return { async fetch(request: Request, identity: unknown) {
        assert.equal(identity, peer)
        const body = await request.json() as { rpcId: string; payload: { args: { clientId: string; eventId: string; outcome: unknown } } }
        const { clientId, eventId, outcome } = body.payload.args
        assert.equal(clientId, 'bridge')
        sent.push({ eventId, outcome })
        if (eventId === 'desktop-wins') push({ type: 'cancel', eventId })
        if (eventId === 'lost') throw new Error('lost receipt')
        return Response.json({ rpcId: body.rpcId, result: { ok: true } })
      } }
    },
  })
  const monitor = new SessionQuestionMonitor(sessionId => changed.push(sessionId))
  const approvals = new SessionApprovalMonitor()
  try { await api.start() } catch (error) { await ctx.fiber.dispose(); throw error }
  monitor.attach(api)
  const detachApproval = approvals.attach(api)
  const ask = (eventId: string, q: unknown, extra = {}) => push({ type: 'waterfall', agentId: 's',
    eventId, event: 'user-questions/request', request: { questions: [q], ...extra } })
  const item = (id: string) => monitor.list('s')!.requests.find(value => value.questionRpcId === id)!.questions[0]!
  return { api, monitor, approvals, push, ask, item, sent, observed, release, changed,
    async close() {
      release()
      detachApproval()
      await api.dispose()
      await ctx.fiber.dispose()
      assert.equal(holds, 0)
    } }
}

for (const version of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) test(version + ' uses one answering peer for ordinary, plan and tool decisions', async () => {
  const h = await carrier(version)
  try {
    h.ask('ordinary', { id: 'cua-first-use', question: 'New feature: computer use', options: [{ label: 'Got it' }] })
    h.ask('plan', { id: 'p', question: 'Review?', detail: 'Plan', options: [{ label: 'Yes' }],
      intent: { kind: 'plan-review', approve: 'Yes' } })
    h.push({ type: 'waterfall', agentId: 's', eventId: 'tool', event: 'approval/request', request: { toolName: 'test' } })
    h.ask('unknown', { ...consent(false), id: 'unknown' })
    await tick()
    assert.deepEqual(h.sent, [{ eventId: 'unknown', outcome: { kind: 'next' } }])
    assert.equal(await h.monitor.answer('s', 'ordinary', [{ id: 'cua-first-use', selected: ['Got it'] }]), 'accepted')
    assert.equal(await h.monitor.answer('s', 'plan', [{ id: 'p', selected: ['Yes'] }]), 'accepted')
    assert.equal(await h.approvals.decide('s', 'tool', 'rejected'), 'accepted')
    assert.equal(h.sent.length, 4)
  } finally { await h.close() }
})

for (const version of ['0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) {
test(version + ' consent timeout indication follows the host, survives replay and never changes a decision ID on hold', async () => {
  const h = await carrier(version)
  try {
    const timeout = { id: randomUUID() }
    h.ask('timed', consent(true), { timeout })
    h.ask('untimed', consent(true))
    h.ask('ordinary', { id: 'q', question: 'Question?' }, { timeout: { id: randomUUID() } })
    await tick()
    assert.deepEqual(h.observed.map(value => value.id), [timeout.id])
    const original = h.item('timed')
    assert.match(original.detail!, /可能过期/)
    assert.doesNotMatch(original.detail!, /30/)
    assert.doesNotMatch(h.item('untimed').detail!, /过期/)
    assert.equal(h.item('ordinary').detail, undefined)
    assert.deepEqual(Object.keys(original).sort(), ['detail', 'header', 'id', 'multiSelect', 'options', 'question'])
    assert.ok(!JSON.stringify(h.monitor.list('s')).includes(timeout.id))
    h.monitor.attach(h.api)
    await tick()
    const replayed = h.item('timed')
    assert.notEqual(replayed.id, original.id)
    assert.match(replayed.detail!, /可能过期/)
    const before = h.changed.length
    h.release()
    await tick()
    assert.ok(h.changed.length > before)
    assert.equal(h.item('timed').id, replayed.id)
    assert.doesNotMatch(h.item('timed').detail!, /过期/)
    assert.equal(await h.monitor.answer('s', 'timed', [{ id: original.id, selected: ['仅本会话允许'] }]), 'invalid')
    assert.equal(await h.monitor.answer('s', 'timed', [{ id: replayed.id, selected: ['拒绝'] }]), 'accepted')
    assert.equal(h.sent.length, 1)
  } finally { await h.close() }
})

for (const state of ['held', 'lost'] as const) test(version + ' ' + state + ' observer cannot imply a deadline or a decision', async () => {
  const h = await carrier(version, state)
  try {
    h.ask('valid', consent(false), { timeout: { id: randomUUID() } })
    h.ask('malformed', consent(true), { timeout: { id: '' } })
    await tick()
    assert.equal(h.observed.length, 1)
    const current = h.item('valid')
    assert.equal(current.detail!.includes('可能过期'), state === 'lost')
    h.release()
    await tick()
    assert.equal(h.item('valid').id, current.id)
    assert.doesNotMatch(h.item('valid').detail!, /过期/)
    assert.doesNotMatch(h.item('malformed').detail!, /过期/)
    assert.deepEqual(h.sent, [])
  } finally { await h.close() }
})

test(version + ' expiry, local desktop win and lost receipt never answer a replacement request', async () => {
  const h = await carrier(version)
  try {
    const timeout = { id: randomUUID() }
    h.ask('expired', consent(false), { timeout })
    await tick()
    const stale = [{ id: h.item('expired').id, selected: ['仅本会话允许'] }]
    const before = h.changed.length
    h.push({ type: 'cancel', eventId: 'expired' })
    await tick()
    assert.equal(h.changed.length, before + 1)
    assert.equal(h.observed[0]?.signal.aborted, true)
    h.ask('desktop-wins', consent(false))
    h.ask('lost', consent(true))
    await tick()
    assert.equal(await h.monitor.answer('s', 'expired', stale), 'conflict')
    assert.equal(await h.monitor.answer('s', 'desktop-wins', stale), 'invalid')
    assert.equal(h.sent.length, 0)
    const answer = [{ id: h.item('desktop-wins').id, selected: ['仅本会话允许'] }]
    const first = h.monitor.answer('s', 'desktop-wins', answer)
    assert.equal(await h.monitor.answer('s', 'desktop-wins', answer), 'conflict')
    assert.equal(await first, 'conflict')
    assert.equal(await h.monitor.answer('s', 'lost', [{ id: h.item('lost').id, selected: ['拒绝'] }]), 'unavailable')
    h.push({ type: 'cancel', eventId: 'lost' })
    await tick()
    assert.deepEqual(h.monitor.list('s')?.requests, [])
    assert.deepEqual(h.sent.map(s => s.eventId), ['desktop-wins', 'lost'])
  } finally { await h.close() }
})
}
