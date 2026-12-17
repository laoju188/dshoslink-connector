import assert from 'node:assert/strict'
import test from 'node:test'
import { readRecommendationHistory, RECOMMENDATION_HISTORY_PAGE, RECOMMENDATION_HISTORY_SCAN_LIMIT, RECOMMENDATION_MAX_HISTORY_BYTES } from '../dist/recommendation-history.js'
import { HostRecommendation } from '../dist/recommendation-host.js'
import { RecommendationFlow } from '../dist/recommendation-flow.js'
import { prepareOfficialRecommendation } from '../dist/recommendation-model.js'
import { recommendationDraftInput, recommendationInput } from '../dist/recommendation-input.js'
import { recommendationLegacyRule } from '../dist/recommendation-quality.js'

const text = value => ({ type: 'text', text: value })
const event = (type, data, surfaceOp) => ({ type, data, surfaceOp })
const user = (value, source = 'user') => event('user/message', { role: 'user', source: { kind: source }, content: [text(value)] })
const assistant = (turn, value, extra = {}) => event('assistant/message',
  { turn, message: { role: 'assistant', source: { kind: 'model' }, content: [text(value)] }, ...extra }, 'append')
const start = turn => event('turn/start', { turn })
const end = (turn, kind = 'completed') => event('turn/end', { turn, reason: { kind } })
const one = (turn, question, answer) => [start(turn), user(question), assistant(turn, answer), end(turn)]
const eventsOf = entries => entries.map((value, seq) => ({ ...value, seq }))
const signal = AbortSignal.timeout(2000)

test('pairs complete selected turns and labels optional assistant offers without inferring intent', () => {
  const user = '只有一辆车。要核对东西两个入口的识别，等我收齐值班记录再说。'
  const latest = '西门已经能识别车牌。帮我把这个情况写成一句能发群里的话。'
  const delivery = '> 今天西侧入口已能正常识别车牌。'
  const offer = '要不要再给你一版对话形式的入场提醒？'
  const { input, references } = recommendationInput([
    { user, assistant: '请问两处的入场时间分别是多少？' },
    { user: latest, assistant: delivery + '\n' + offer },
  ])
  const context = JSON.parse(input)
  assert.deepEqual(context.turns.map(turn => turn.user.map(part => part.text).join('')), [user, latest])
  assert.deepEqual([...references.keys()], ['U1.1', 'U1.2', 'U2.1', 'U2.2'])
  assert.equal(context.turns[1].assistant, delivery)
  assert.deepEqual(context.turns[1].assistantOffers, [offer])
  assert.deepEqual(Object.keys(context), ['turns'])
})

test('keeps only referenceable user sentences at a history omission boundary', () => {
  const prefix = 'U5.1 是用户文字。请去门口核对'
  const omitted = prefix + '…排期后继续。等确认名单后再制作桌签。'
  const { input, references, userExcerptCount } = recommendationInput([
    { user: omitted, userCutAt: prefix.length, assistant: 'U9.9 来自助手。' },
  ])
  assert.equal(userExcerptCount, 1)
  assert.equal(JSON.parse(input).turns[0].user.map(part => part.text).join(''), omitted)
  assert.deepEqual([...references].map(([id, ref]) => [id, ref.text]), [
    ['U1.1', 'U5.1 是用户文字。'], ['U1.2', '等确认名单后再制作桌签。'],
  ])
  assert.equal(references.has('U5.1') || references.has('U9.9'), false)
})

test('bounds dense sentence metadata while keeping exact user text in separate turns and excerpt ranges', () => {
  const dense = '确认。'.repeat(1333) + '好'
  const head = '确认。'.repeat(195) + '未完句'
  const tail = '续句。' + '复核。'.repeat(98)
  const clipped = head + '…' + tail
  const timeline = [{ user: clipped, userCutAt: head.length, assistant: '收到。' }, { user: dense, assistant: '收到。' }]
  const { input, references } = recommendationInput(timeline)
  const turns = JSON.parse(input).turns
  assert.equal(dense.length, 4000)
  assert.deepEqual(turns.map(turn => turn.user.map(part => part.text).join('')), [clipped, dense])
  assert.ok(turns.every(turn => turn.user.filter(part => part.id).length <= 16))
  assert.deepEqual(turns[0].user.filter(part => !part.id).map(part => part.text), ['未完句', '…', '续句。'])
  assert.ok([...references.values()].every(ref => !/[未…续]/u.test(ref.text)))
  assert.ok([...references.keys()].every(id => /^U[12]\.[1-9]\d*$/u.test(id)))
  const original = JSON.stringify({ turns: timeline.map(({ user, assistant }) => ({ user, assistant })) })
  assert.ok(Buffer.byteLength(input) - Buffer.byteLength(original) <= 860)
})

test('the draft model sees the correction and the complete dense input without reference metadata', () => {
  const front = '请用蓝笔整理名单。改用黑笔。'
  const userText = front + '备注。'.repeat(310)
  const timeline = [{ user: userText, assistant: '收到。' }]
  const { input, userExcerptCount } = recommendationDraftInput(timeline)
  assert.deepEqual(JSON.parse(input).turns, timeline)
  assert.equal(userExcerptCount, 0)
  assert.ok(Buffer.byteLength(input) < Buffer.byteLength(recommendationInput(timeline).input))
})

test('reads a finished plain-text draft inside a fenced block without treating source code as prose', () => {
  const user = '周三的档案培训改到东楼资料室，请写一条能直接发群里的简短培训提醒。'
  const ready = '各位，周三档案培训改到东楼资料室，请带好工牌，谢谢。'
  const fence = (language, body) => ['\x60'.repeat(3) + language, body, '\x60'.repeat(3)].join('\n')
  const next = '请写一条能直接发群里的档案培训提醒。'
  const state = assistant => recommendationLegacyRule(next, [{ user, assistant }], 1, user) === 'already-delivered'
    ? 'delivered' : 'unconfirmed'
  assert.equal(state('> ' + ready), 'delivered')
  assert.equal(state(fence('text', ready)), 'delivered')
  assert.equal(state(fence('plaintext', ready.replace('资料室', '资料室\n'))), 'delivered')
  assert.equal(state(fence('js', 'const message = "' + ready + '";')), 'unconfirmed')
  assert.equal(state(fence('text', 'print("' + ready + '")')), 'unconfirmed')
  assert.equal(state(fence('text', '周三和东楼资料室这两个信息要写清楚。')), 'unconfirmed')
  assert.equal(state(fence('text', ready.replace('请带好工牌', '材料待补'))), 'unconfirmed')
  assert.equal(state('\x60'.repeat(3) + 'text\n' + ready), 'unconfirmed')
})

function storage(entries, fields = {}) {
  const events = eventsOf(entries)
  const observed = { reads: [], closed: false }
  const handle = {
    id: 'session', header: { id: 'session', createdAt: 15 }, inheritedEventCount: 0,
    async read(offset, count) { observed.reads.push([offset, count]); return { events: events.slice(offset, offset + count) } },
    async close() { observed.closed = true },
    ...fields,
  }
  const persistence = { async open(id, mode) {
    assert.equal(id, 'session'); assert.equal(mode, 'read')
    return handle
  } }
  return { persistence, ctx: { get: () => persistence }, observed }
}

test('keeps only recent complete exchanges from the current branch and excludes internal messages', async () => {
  const entries = [
    ...one(1, 'INHERITED', 'parent'),
    ...one(2, 'BEFORE_CHECKPOINT', 'obsolete'),
    event('user/message', { source: { kind: 'compact-checkpoint' }, content: [text('HIDDEN_SUMMARY')] }, 'replace'),
    start(3), user('明确改走第二个方案。'), user('RUNTIME_CONTEXT', 'runtime-context'),
    user('PRIVATE_WORKSPACE_INSTRUCTIONS', 'agent-instructions'), user('PRIVATE_SKILL_CATALOG', 'skill-catalog'),
    user('PRIVATE_TIME_CONTEXT', 'time-context'),
    assistant(3, 'INTERIM'), event('tool/result', { content: [text('RAW_TOOL_OUTPUT')] }),
    assistant(3, '接着可以核对该方案的恢复步骤。'), end(3),
    start(4), user('BACKGROUND_ROLE', 'dshos-link-task'), assistant(4, 'INTERNAL_REPLY'), end(4),
    ...one(5, '请按「示例」的角色处理以下请求。\nPRIVATE_ROLE_DIRECTIVE\n以下是我的请求：\n\n任务正文。', 'expert'),
    start(6), user('CANCELLED'), assistant(6, 'cancelled'), end(6, 'aborted'),
    start(7), user('INTERRUPTED'), assistant(7, 'interrupted', { interrupted: true }), end(7),
    ...one(8, '先写旧用户升级步骤。', '只需提供回退说明。'),
  ]
  const { ctx, observed } = storage(entries, { inheritedEventCount: 4 })
  const history = await readRecommendationHistory(ctx, 'session', 15, entries.length, 9, signal, () => true)
  assert.deepEqual(history.exchanges, [{ user: '明确改走第二个方案。', assistant: '接着可以核对该方案的恢复步骤。' },
    { user: '先写旧用户升级步骤。', assistant: '只需提供回退说明。' }])
  assert.deepEqual(history.observation, { source: 'stored', fallback: 'none', selectedTurnOffsets: [-6, -1, 0], inspectedEvents: entries.length - 8 })
  assert.deepEqual(observed.reads, [[4, entries.length - 4]])
  assert.equal(observed.closed, true)
})

test('only exact native context sources may accompany a single ordinary prompt', async () => {
  const notices = ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context'].map(source => user('PRIVATE', source))
  const candidates = [
    { extras: [], eligible: true },
    { extras: [user('SECOND_USER')], eligible: false },
    { extras: [user('UNKNOWN', 'unknown')], eligible: false },
    { extras: [user('RELAY', 'agent-message')], eligible: false },
    { extras: [user('BACKGROUND_EXPERT', 'dshos-link-task')], eligible: false },
    { extras: [user('SKILL_CONTENT', 'skill-invocation')], eligible: false },
  ]
  for (const { extras, eligible } of candidates) {
    const entries = [start(1), user('明确用户要求'), ...notices, ...extras, assistant(1, '最终回复'), end(1)]
    const { ctx } = storage(entries)
    const history = await readRecommendationHistory(ctx, 'session', 15, entries.length, 2, signal, () => true)
    assert.deepEqual(history.exchanges, eligible ? [{ user: '明确用户要求', assistant: '最终回复' }] : [])
  }
  const entries = [start(1), ...notices, assistant(1, '不可独立成为对话'), end(1)]
  assert.deepEqual((await readRecommendationHistory(storage(entries).ctx, 'session', 15, entries.length, 2, signal, () => true)).exchanges, [])
})

test('reads a bounded suffix, retains a recent correction and withholds unconfirmed log identities', async () => {
  const many = Array.from({ length: 80 }, (_, n) => one(n, '早'.repeat(2000) + `末尾纠正${n}`, '答'.repeat(1200))).flat()
  const { ctx, observed } = storage(many)
  const { exchanges } = await readRecommendationHistory(ctx, 'session', 15, many.length, 80, signal, () => true)
  assert.ok(exchanges.length > 0 && exchanges.length <= 3)
  assert.match(exchanges.at(-1).user, /末尾纠正79$/u)
  assert.ok(Buffer.byteLength(JSON.stringify(exchanges)) <= RECOMMENDATION_MAX_HISTORY_BYTES)
  assert.deepEqual(observed.reads, [[many.length - RECOMMENDATION_HISTORY_PAGE, RECOMMENDATION_HISTORY_PAGE]])
  const misplaced = storage(many, { header: { id: 'wrong-session', createdAt: 15 } })
  assert.deepEqual((await readRecommendationHistory(misplaced.ctx, 'session', 15, many.length, 80, signal, () => true)).exchanges, [])
  assert.deepEqual(misplaced.observed.reads, [])
  assert.deepEqual((await readRecommendationHistory(ctx, 'session', 15, many.length, 80, signal, () => false)).exchanges, [])
})

test('uses the live source when the latest saved events are not yet readable', async () => {
  const beforeSeq = 61
  const stored = storage(one(1, 'old', 'old'))
  const events = eventsOf([...Array.from({ length: 57 }, () => event('fixture', {})),
    ...one(2, '在同一会话继续核对。', '协助核对原稿。')])
  let queries = 0
  const query = { async readEvent(request) {
    queries++
    assert.deepEqual(request, { sessionId: 'session', seq: 60, before: 50 })
    return { session: { id: 'session', createdAt: 15 }, inheritedEventCount: 55,
      startSeq: 10, endSeq: 60, events: events.slice(10) }
  } }
  const ctx = { get: name => name === 'sessionPersistence' ? stored.persistence : query }
  const history = await readRecommendationHistory(ctx, 'session', 15, beforeSeq, 3, signal, () => true)
  assert.deepEqual(history.exchanges, [
    { user: '在同一会话继续核对。', assistant: '协助核对原稿。' },
  ])
  assert.deepEqual(history.observation, { source: 'live', fallback: 'stored-window-incomplete', selectedTurnOffsets: [-1, 0], inspectedEvents: 6 })
  assert.equal(queries, 1)
  assert.equal(stored.observed.closed, true)
})

test('pages backward across a long tool trace and submits only recent completed turns', async () => {
  const entries = [start(1), user('更正归档目录，原材料仍按统一的名称整理。'),
    ...Array.from({ length: 230 }, () => event('tool/result', { content: [text('PRIVATE_TOOL_PAYLOAD')] })),
    assistant(1, '已经核对归档目录。'), end(1), ...one(2, '接下来核对归档副本。', '先核对目录。')]
  const { ctx, observed } = storage(entries)
  const { exchanges, observation } = await readRecommendationHistory(ctx, 'session', 15, entries.length, 3, signal, () => true)
  assert.deepEqual(observation.selectedTurnOffsets, [-2, -1, 0])
  assert.equal(observation.inspectedEvents, entries.length)
  assert.ok(observed.reads.length > 4 && observed.reads.every(([, count]) => count <= RECOMMENDATION_HISTORY_PAGE))
  assert.doesNotMatch(JSON.stringify(exchanges), /PRIVATE_TOOL_PAYLOAD/)

  const missingTail = storage([])
  const events = eventsOf(entries)
  const query = {
    async readEvent({ seq, before }) {
      assert.ok(before <= 50)
      return { session: { id: 'session', createdAt: 15 }, inheritedEventCount: 0,
        startSeq: seq - before, endSeq: seq, events: events.slice(seq - before, seq + 1) }
    },
  }
  const live = await readRecommendationHistory({ get: name => name === 'sessionQuery' ? query : missingTail.persistence },
    'session', 15, entries.length, 3, signal, () => true)
  assert.deepEqual(live.exchanges, exchanges)
  assert.equal(live.observation.source, 'live')
})

test('stops with complete newer turns when the scan cap cuts through an older turn', async () => {
  const entries = [start(1), user('NEVER_INCOMPLETE'),
    ...Array.from({ length: RECOMMENDATION_HISTORY_SCAN_LIMIT + 20 }, () => event('fixture', {})),
    assistant(1, 'never incomplete'), end(1), ...one(2, '用户最新真实目标。', '最终答复。')]
  const { ctx, observed } = storage(entries)
  const result = await readRecommendationHistory(ctx, 'session', 15, entries.length, 3, signal, () => true)
  assert.equal(result.observation.fallback, 'scan-limit')
  assert.equal(result.observation.inspectedEvents, RECOMMENDATION_HISTORY_SCAN_LIMIT)
  assert.equal(observed.reads.reduce((total, [, count]) => total + count, 0), RECOMMENDATION_HISTORY_SCAN_LIMIT)
  assert.deepEqual(result.exchanges, [{ user: '用户最新真实目标。', assistant: '最终答复。' }])
})

test('a stored size cap, changing generation, or corrupt page keeps uncertain history out', async () => {
  const entries = [...Array.from({ length: 80 }, () => event('fixture', {})), ...one(1, '用户原话。', '最终回复。')]
  const snapshot = (revision, sizeBytes = 1500) => ({ header: { id: 'session', createdAt: 15 }, revision, sizeBytes })
  const size = storage(entries)
  size.persistence.stat = async () => snapshot('same', 33 * 1024 * 1024)
  const large = await readRecommendationHistory(size.ctx, 'session', 15, entries.length, 2, signal, () => true)
  assert.equal(large.observation.fallback, 'stored-size-limit')
  assert.deepEqual(size.observed.reads, [])
  const changing = storage(entries)
  let revision = 0
  changing.persistence.stat = async () => snapshot(String(revision++))
  const stale = await readRecommendationHistory(changing.ctx, 'session', 15, entries.length, 2, signal, () => true)
  assert.deepEqual(stale.exchanges, [])
  assert.equal(changing.observed.closed, true)
  const bad = storage(entries, { async read(offset, count) {
    const chunk = eventsOf(entries).slice(offset, offset + count)
    chunk[0].seq++
    return { events: chunk }
  } })
  assert.deepEqual((await readRecommendationHistory(bad.ctx, 'session', 15, entries.length, 2, signal, () => true)).exchanges, [])
})

const tick = () => new Promise(resolve => setImmediate(resolve))

test('switching views or revoking access while history is pending calls no model and offers nothing', async () => {
  for (const invalidate of ['switch', 'signout', 'revoke', 'settings']) {
    const events = new Map()
    const session = { id: 'session', header: { id: 'session', createdAt: 15 } }
    const other = { id: 'other', header: { id: 'other', createdAt: 16 } }
    const pending = Promise.withResolvers(), opened = Promise.withResolvers(), read = Promise.withResolvers()
    let modelCalls = 0, allowed = true
    const services = {
      llm: { async prepareCall() { modelCalls++; throw Error('no model on revoked view') } },
      agents: { get: () => ({ model: { current: () => ({ provider: 'deepseek-account', model: 'test' }) } }) },
      sessions: { get: id => id === 'session' ? session : other },
      workspaceRegistry: { list: () => [{ id: 'w', sessionIds: ['session', 'other'] }] },
      deepseekAccount: {
        async getDeviceIdentity() { return { userId: 'isolated' } },
        async *watch(signal) { yield {}; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) },
      },
      sessionPersistence: { open() { opened.resolve(); return pending.promise } },
    }
    const host = new HostRecommendation({ get: name => services[name], on(name, callback) {
      events.set(name, callback); return () => events.delete(name)
    } })
    const origins = [], ended = []
    const budget = { settings: () => ({ enabled: true, revision: 1 }), isEnabled: () => true,
      limitReached: () => false, allows: () => true, prepare(origin) { origins.push(origin); return { id: 'fixture', origin } },
      start() { assert.fail('revoked view created a billable attempt') }, end: (_, value) => ended.push(value) }
    host.attach(new RecommendationFlow(budget), budget)
    const view = (action, sessionId = 'session', viewId = 'old') =>
      host.view({ sessionId, action, viewId }, 'fixture', () => allowed, false)
    try {
      view('view'); await tick()
      for (const [i, item] of one(2, 'current', 'answer').entries()) events.get('session/event')(session, { ...item, seq: 4 + i })
      await opened.promise
      assert.equal(origins.length, 1)
      if (invalidate === 'switch') { view('leave'); view('view', 'other', 'new') }
      else if (invalidate === 'signout') events.get('deepseek-account/signed-out')()
      else if (invalidate === 'settings') host.settingsChanged()
      else { allowed = false; view('leave') }
      pending.resolve({ id: 'session', header: session.header, inheritedEventCount: 0,
        async read() { assert.fail('view invalidated before the history open completed') }, async close() { read.resolve() } })
      await read.promise
      assert.equal(modelCalls, 0)
      assert.deepEqual(ended, ['cancelled'])
      assert.equal(view('view', 'other', 'other-view').offer, undefined)
    } finally { host.close() }
  }
})

test('one admitted stream cannot publish a late recommendation after its audience or deadline ends', async () => {
  for (const invalidation of ['leave', 'deadline']) {
    const stream = Promise.withResolvers(), began = Promise.withResolvers(), settled = Promise.withResolvers()
    const origin = { ownerScope:'owner', workspaceId:'w', sessionId:'s', turnId:'t', model:'m', settingsRevision:1 }
    let starts = 0
    const budget = {
      prepare: origin => ({ id: 'i', origin }), allows: () => true, start() { starts++; began.resolve(); return true },
      end(_attempt, reason) { settled.resolve(reason) },
    }
    const flow = new RecommendationFlow(budget, invalidation === 'deadline' ? 25 : 500)
    const running = flow.fromCompletedTurn({ origin, userText:'question', answerText:'answer' }, () => origin,
      async () => () => stream.promise)
    await began.promise
    if (invalidation === 'leave') flow.invalidateSession(origin.sessionId)
    assert.equal(await settled.promise, invalidation === 'deadline' ? 'timeout' : 'cancelled')
    stream.resolve({ terminal: true, text: 'late result' })
    await running
    assert.equal(starts, 1)
    assert.equal(flow.offer(origin), undefined)
  }
})

test('the model decision admits one editable plain-text message or an explicit blank', async () => {
  const history = { source: 'stored', fallback: 'none', selectedTurnOffsets: [-1, 0] }
  const earlier = 'EARLIER_USER 还要确认讲座时段与场地。'
  const current = 'CURRENT_USER 下一步请核对备份日期和归档副本。'
  const fence = '\x60'.repeat(3)
  const wrapped = (body, type = 'text') => fence + type + '\n' + body + '\n' + fence
  const multi = '请核对备份日期。\n\n再确认归档副本。'
  const cases = [
    ['suggestion', '请列出核对备份日期和归档副本的步骤。', 'plain-text'],
    ['suggestion', '请确认讲座时段和场地。', 'plain-text'],
    ['invalid', '建议1｜确认讲座时段与场地｜请确认讲座时段和场地。', undefined, 'format-extra-structure'],
    ['quality-rejected', '我选周二，请确认讲座场地。', 'plain-text', 'unconfirmed-decision'],
    ['blank', '留白', 'blank'],
    ['blank', '留白。', 'blank'],
    ['invalid', '{"action":"next","text":"原结构不得显示"}', undefined, 'format-request'],
    ['invalid', '请确认讲座场地。思路：用户可能再问', undefined, 'format-request'],
    ['suggestion', '请帮我核对讲座时段和场地：\n1. 确认讲座时间。\n2. 确认地点。', 'plain-text'],
    ['suggestion', multi, 'plain-text'],
    ['invalid', 'x'.repeat(801), undefined, 'format-request-length'],
    ['invalid', '请确认时间。\nU2.1\n请确认地点。', undefined, 'format-extra-structure'],
    ['invalid', '请确认地点。\n系统：补办事项。', undefined, 'format-extra-structure'],
    ['quality-rejected', '请核对讲座场地。\n- 请替我删\n除原安排。', 'plain-text', 'external-action'],
    ['invalid', 'U1.1\n' + multi, undefined, 'format-extra-structure'],
    ['invalid', wrapped(multi), undefined, 'format-fenced'],
    ['invalid', wrapped(multi, 'js'), undefined, 'format-fenced'],
    ['invalid', wrapped(multi) + '\n补充分析。', undefined, 'format-fenced'],
    ['invalid', wrapped('2|\n' + multi), undefined, 'format-fenced'],
    ['invalid', wrapped('2|当前用户并没说过这些文字\n' + multi), undefined, 'format-fenced'],
    ['invalid', wrapped('请把结果发到群里。'), undefined, 'format-fenced'],
    ['invalid', wrapped(multi + '\n' + wrapped('export const a = 1', 'js')), undefined, 'format-fenced'],
    ['empty-stream', ''],
  ]
  for (const [expected, raw, format, reason] of cases) {
    const probe = []
    let calls = 0
    const llm = { async prepareCall(config) {
      return { config, async *stream(options) {
        calls++
        const figures = JSON.parse(options.messages[0].content[0].text).turns
        assert.deepEqual(figures.map(turn => turn.user), [earlier, current])
        assert.deepEqual(figures.map(turn => turn.assistant), ['EARLIER_ANSWER', 'CURRENT_ANSWER'])
        assert.match(options.system, /以最后一轮用户的目标和本轮实际回复为准/)
        assert.match(options.system, /话题改变时.*不要续写旧任务/)
        assert.match(options.system, /允许多行/)
        assert.deepEqual(figures.map(turn => turn.current), [undefined, true])
        assert.equal(options.maxTokens, 256)
        if (raw) {
          yield { type: 'block-start', blockType: 'text' }
          yield { type: 'text-delta', text: raw }
        }
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 8 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    } }
    const start = await prepareOfficialRecommendation(llm, async () => true, { history, sink: { record: value => probe.push(value) } })({
      origin: { model: 'fixture' }, userText: current, answerText: 'CURRENT_ANSWER',
      recentTurns: [{ user: earlier, assistant: 'EARLIER_ANSWER' }],
    }, signal)
    const reply = await start(signal)
    assert.equal(calls, 1)
    assert.equal(reply.text, expected === 'suggestion' ? raw : undefined)
    assert.deepEqual(reply.usage, { input: 20, output: 8 })
    assert.equal(probe[0].result, expected)
    assert.equal(probe[0].format, format)
    assert.equal(probe[0].invalidReason, expected === 'invalid' ? reason : undefined)
    assert.equal(probe[0].qualityReason, expected === 'quality-rejected' ? reason : undefined)
    assert.deepEqual(Object.keys(probe[0]).sort(), ['availableReferenceCount', 'effectiveEffort', 'effortPolicy', 'fallback', 'finish',
      ...(format ? ['format'] : []), 'hasText', 'inputBytes', ...(expected === 'invalid' ? ['invalidReason'] : []),
      ...(expected === 'quality-rejected' ? ['qualityReason'] : []), 'result', 'selectedTurnOffsets', 'source', 'systemBytes', 'userExcerptCount'])
    assert.deepEqual(probe[0].selectedTurnOffsets, [-1, 0])
    assert.doesNotMatch(JSON.stringify(probe), /CURRENT_|EARLIER_|备份日期|讲座时段/)
  }
})

test('do not turn a quoted assistant response or a pause into a new user message', async () => {
  const picture = '只看本条附图。请按从左到右的顺序说出三个色块的颜色，回复格式为“F36LAN1Z 颜色 颜色 颜色”。看不到图请回复“F36LAN1Z 未读取”。不要用工具，不操作电脑。'
  const colors = 'F36LAN1Z 黄色 蓝色 红色'
  for (const [userText, draft, keep = false] of [
    [picture, 'F36LAN1Z 未读取'], [picture, '“F36LAN1Z 未读取”。'], [picture, 'F36LAN1Z 颜色 颜色 颜色'],
    ['如果失败，请回答「无法读取」。', '无法读取。'], ['If unavailable, reply with "Unable to read".', 'Unable to read'],
    ['先暂停。', '改成三条简短的提示。'],
    [picture, '如果没有图片，为什么要回复“F36LAN1Z 未读取”？', true],
    ['我会回复“周一见”。', '周一见', true],
    ['先暂停背景音乐。', '改成三条简短的提示。', true],
    ['请整理一张颜色表。', '再加一列色号。', true],
  ]) {
    let calls = 0
    const llm = { async prepareCall(config) {
      return { config, async *stream() {
        calls++
        yield { type: 'block-start', blockType: 'text' }
        yield { type: 'text-delta', text: draft }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    } }
    const abort = new AbortController().signal
    const run = await prepareOfficialRecommendation(llm, async () => true)({
      origin: { model: 'fixture' }, userText, answerText: colors,
      recentTurns: [{ user: '只回复“再加一列色号。”', assistant: '好的' }],
    }, abort)
    const reply = await run(abort)
    assert.equal(calls, 1)
    assert.equal(reply.terminal, true)
    assert.equal(reply.text, keep ? draft : undefined, draft)
  }
})
