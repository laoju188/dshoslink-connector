import assert from 'node:assert/strict'
import test from 'node:test'
import type { PairingV1HttpRequest } from '../src/pairing-backend.js'
import { CriticalNotificationHub } from '../src/critical-notification.js'
import {
  SESSION_QUESTION_LIST_PATH,
  SESSION_QUESTION_RESPONSE_PATH,
  SessionQuestionMonitor,
  createSessionQuestionListRequestHandler,
  createSessionQuestionResponseRequestHandler,
  type DshQuestionApiProxy,
  type SessionQuestionSource,
} from '../src/session-question.js'

const AUTHORIZATION = 'DSHOSLinkV1 test-token'
const GENERATION = 'test-generation'

function authorizer() {
  return {
    authorize(authorization: unknown, generation: unknown): boolean {
      return authorization === AUTHORIZATION && generation === GENERATION
    },
  }
}

function request(path: string, value: unknown,
  overrides: Partial<PairingV1HttpRequest> = {}): PairingV1HttpRequest {
  return {
    method: 'POST',
    path,
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify(value)),
    authorization: AUTHORIZATION,
    connectionGeneration: GENERATION,
    ...overrides,
  }
}

class FakeQuestionApiProxy implements DshQuestionApiProxy {
  readonly responses: unknown[] = []
  receipt: unknown = { accepted: true }
  responseGate: Promise<void> | undefined
  private readonly frames: unknown[] = []
  private wake: (() => void) | undefined

  readonly events = {
    mux: (_request: unknown, signal: AbortSignal): AsyncIterable<unknown> => this.stream(signal),
  }

  push(frame: unknown): void {
    this.frames.push(frame)
    this.wake?.()
  }

  async respond(response: unknown): Promise<unknown> {
    this.responses.push(response)
    await this.responseGate
    return this.receipt
  }

  private async *stream(signal: AbortSignal): AsyncIterable<unknown> {
    while (!signal.aborted) {
      if (this.frames.length === 0) {
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            signal.removeEventListener('abort', wake)
            if (this.wake === wake) this.wake = undefined
            resolve()
          }
          this.wake = wake
          signal.addEventListener('abort', wake, { once: true })
        })
      }
      while (this.frames.length > 0) yield this.frames.shift()
    }
  }
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let index = 0; index < 200 && !check(); index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(check(), true)
}

function requestedFrame(sessionId = 'session-1', rpcId = 'question-rpc-1'): Record<string, unknown> {
  return {
    rpcId,
    payload: {
      type: 'question/requested',
      sessionId,
      questions: [{
        id: 'choice',
        question: '选择一个方案',
        detail: '这里是方案说明。',
        header: '方案',
        options: [
          { label: 'A', description: '方案 A' },
          { label: 'B' },
        ],
        intent: { kind: 'plan-review', approve: 'A' },
      }, {
        id: 'checks',
        question: '选择检查项',
        options: [{ label: '测试' }, { label: '文档' }],
        multiSelect: true,
      }],
    },
  }
}

test('projects one official DSH question batch and answers it atomically', async () => {
  const api = new FakeQuestionApiProxy()
  const monitor = new SessionQuestionMonitor()
  const detach = monitor.attach(api)
  api.push(requestedFrame())
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)

  const listed = await createSessionQuestionListRequestHandler(authorizer(), monitor)(request(
    SESSION_QUESTION_LIST_PATH,
    { type: 'session_question_list_request', protocolVersion: 1, sessionId: 'session-1' },
  ))
  assert.deepEqual({ status: listed.status, body: JSON.parse(listed.body) }, {
    status: 200,
    body: {
      type: 'session_question_list',
      protocolVersion: 1,
      sessionId: 'session-1',
      truncated: false,
      requests: [{
        questionRpcId: 'question-rpc-1',
        questions: [{
          id: 'choice',
          question: '选择一个方案',
          detail: '这里是方案说明。',
          header: '方案',
          options: [
            { label: 'A', description: '方案 A' },
            { label: 'B' },
          ],
          multiSelect: false,
        }, {
          id: 'checks',
          question: '选择检查项',
          options: [{ label: '测试' }, { label: '文档' }],
          multiSelect: true,
        }],
      }],
    },
  })

  const answered = await createSessionQuestionResponseRequestHandler(authorizer(), monitor)(request(
    SESSION_QUESTION_RESPONSE_PATH,
    {
      type: 'session_question_answer_request',
      protocolVersion: 1,
      sessionId: 'session-1',
      questionRpcId: 'question-rpc-1',
      answers: [
        { id: 'choice', selected: ['A'] },
        { id: 'checks', selected: ['测试'], custom: '  同时检查打包  ' },
      ],
    },
  ))
  assert.deepEqual(api.responses, [{
    type: 'client-response',
    rpcId: 'question-rpc-1',
    result: {
      ok: true,
      value: {
        sessionId: 'session-1',
        answer: {
          answers: [
            { id: 'choice', selected: ['A'] },
            { id: 'checks', selected: ['测试'], custom: '同时检查打包' },
          ],
        },
      },
    },
  }])
  assert.deepEqual(answered, {
    status: 200,
    contentType: 'application/json',
    body: '{"type":"session_question_response_accepted","protocolVersion":1,"accepted":true}',
  })
  assert.deepEqual(monitor.list('session-1'), { requests: [], truncated: false })
  detach()
})

test('preserves per-question skip and official whole-batch cancellation', async () => {
  const api = new FakeQuestionApiProxy()
  const monitor = new SessionQuestionMonitor()
  const detach = monitor.attach(api)
  api.push(requestedFrame())
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)

  assert.equal(await monitor.answer('session-1', 'question-rpc-1', [
    { id: 'choice', selected: [] },
    { id: 'checks', selected: [] },
  ]), 'accepted')
  assert.deepEqual(api.responses[0], {
    type: 'client-response',
    rpcId: 'question-rpc-1',
    result: {
      ok: true,
      value: {
        sessionId: 'session-1',
        answer: { answers: [
          { id: 'choice', selected: [] },
          { id: 'checks', selected: [] },
        ] },
      },
    },
  })

  api.push({ ...requestedFrame(), rpcId: 'question-rpc-2' })
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)
  assert.equal(await monitor.cancel('session-1', 'question-rpc-2'), 'accepted')
  assert.deepEqual(api.responses[1], {
    type: 'client-response',
    rpcId: 'question-rpc-2',
    result: {
      ok: false,
      error: {
        code: 'cancelled',
        message: 'the user closed this question request',
        details: {},
      },
    },
  })
  detach()
})

test('rejects mismatched answers and serializes one-shot response claims', async () => {
  const api = new FakeQuestionApiProxy()
  const monitor = new SessionQuestionMonitor()
  const detach = monitor.attach(api)
  api.push(requestedFrame())
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)

  const invalidAnswers = [
    [{ id: 'checks', selected: [] }, { id: 'choice', selected: [] }],
    [{ id: 'choice', selected: ['missing'] }, { id: 'checks', selected: [] }],
    [{ id: 'choice', selected: ['A'], custom: 'custom' }, { id: 'checks', selected: [] }],
    [{ id: 'choice', selected: ['A'] }],
  ]
  for (const answers of invalidAnswers) {
    assert.equal(await monitor.answer('session-1', 'question-rpc-1', answers), 'invalid')
  }
  assert.equal(api.responses.length, 0)

  let release = (): void => undefined
  api.responseGate = new Promise<void>(resolve => { release = resolve })
  const first = monitor.answer('session-1', 'question-rpc-1', [
    { id: 'choice', selected: ['B'] },
    { id: 'checks', selected: [], custom: '自定义检查' },
  ])
  await waitFor(() => api.responses.length === 1)
  assert.equal(await monitor.cancel('session-1', 'question-rpc-1'), 'conflict')
  release()
  assert.equal(await first, 'accepted')
  detach()
})

test('withdraws resolved questions and maps late or unknown responses to conflict', async () => {
  const api = new FakeQuestionApiProxy()
  const monitor = new SessionQuestionMonitor()
  const detach = monitor.attach(api)
  api.push(requestedFrame())
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)
  api.push({
    rpcId: 'resolved-event',
    payload: {
      type: 'question/resolved',
      sessionId: 'session-1',
      questionRpcId: 'question-rpc-1',
      outcome: 'answered',
    },
  })
  await waitFor(() => monitor.list('session-1')?.requests.length === 0)
  assert.equal(await monitor.cancel('session-1', 'question-rpc-1'), 'conflict')

  api.push({ ...requestedFrame(), rpcId: 'question-rpc-2' })
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)
  api.receipt = { accepted: false, reason: 'not-pending' }
  assert.equal(await monitor.cancel('session-1', 'question-rpc-2'), 'conflict')
  assert.equal(monitor.list('session-1')?.requests.length, 0)
  detach()
})

test('notifies the matching session when a question appears or resolves', async () => {
  const api = new FakeQuestionApiProxy()
  const changed: string[] = []
  const monitor = new SessionQuestionMonitor(sessionId => changed.push(sessionId))
  const detach = monitor.attach(api)
  api.push(requestedFrame())
  await waitFor(() => changed.length === 1)
  assert.deepEqual(changed, ['session-1'])

  api.push({
    rpcId: 'resolved-event',
    payload: {
      type: 'question/resolved',
      sessionId: 'session-1',
      questionRpcId: 'question-rpc-1',
      outcome: 'cancelled',
    },
  })
  await waitFor(() => changed.length === 2)
  assert.deepEqual(changed, ['session-1', 'session-1'])
  detach()
})

test('withdraws visible questions and notifies the session when the monitor detaches', async () => {
  const api = new FakeQuestionApiProxy()
  const changed: string[] = []
  const monitor = new SessionQuestionMonitor(sessionId => changed.push(sessionId))
  const detach = monitor.attach(api)
  api.push(requestedFrame())
  await waitFor(() => monitor.list('session-1')?.requests.length === 1)

  detach()

  assert.equal(monitor.list('session-1'), undefined)
  assert.deepEqual(changed, ['session-1', 'session-1'])
})

test('semantic notification hook suppresses the same question replay after reconnect', async () => {
  const hub = new CriticalNotificationHub(() => 1_000, () => Buffer.alloc(16, 7))
  const observed: string[] = []
  hub.subscribe(event => observed.push(event.eventId))
  const monitor = new SessionQuestionMonitor(
    () => undefined,
    (sessionId, questionRpcId) => {
      hub.emitOnce('QUESTION_PENDING', sessionId, questionRpcId)
    },
  )
  const sessionId = '\uD800'.repeat(256)
  const questionRpcId = '\u0001'.repeat(256)

  const first = new FakeQuestionApiProxy()
  const detachFirst = monitor.attach(first)
  first.push(requestedFrame(sessionId, questionRpcId))
  await waitFor(() => observed.length === 1)
  detachFirst()

  const replay = new FakeQuestionApiProxy()
  const detachReplay = monitor.attach(replay)
  replay.push(requestedFrame(sessionId, questionRpcId))
  await waitFor(() => monitor.list(sessionId)?.requests.length === 1)
  assert.equal(observed.length, 1)
  detachReplay()
})

test('handlers fail closed for unauthorized, non-canonical and unsupported input', async () => {
  let answerCalls = 0
  const source: SessionQuestionSource = {
    list() {
      return { requests: [], truncated: false }
    },
    async answer() {
      answerCalls += 1
      return 'unavailable'
    },
    async cancel() {
      return 'unavailable'
    },
  }
  const list = createSessionQuestionListRequestHandler(authorizer(), source)
  const respond = createSessionQuestionResponseRequestHandler(authorizer(), source)
  const listBody = {
    type: 'session_question_list_request', protocolVersion: 1, sessionId: 'session-1',
  }
  const answerBody = {
    type: 'session_question_answer_request', protocolVersion: 1,
    sessionId: 'session-1', questionRpcId: 'question-rpc-1',
    answers: [{ id: 'choice', selected: [] }],
  }
  assert.deepEqual(await list(request(SESSION_QUESTION_LIST_PATH, listBody, {
    authorization: undefined,
  })), { status: 401, body: '' })
  assert.deepEqual(await list(request(SESSION_QUESTION_LIST_PATH, listBody, {
    method: 'GET',
  })), { status: 405, body: '' })
  assert.deepEqual(await list(request(`${SESSION_QUESTION_LIST_PATH}?x=1`, listBody)), {
    status: 400, body: '',
  })
  assert.deepEqual(await respond(request(SESSION_QUESTION_RESPONSE_PATH, {
    ...answerBody,
    answers: [{ id: 'choice', selected: ['A', 'A'] }],
  })), { status: 400, body: '' })
  assert.deepEqual(await respond(request(SESSION_QUESTION_RESPONSE_PATH, answerBody)), {
    status: 503, body: '',
  })
  assert.equal(answerCalls, 1)
})

test('a late consent receipt cannot remove a newer card after withdrawal or reconnect', async () => {
  const api = new FakeQuestionApiProxy()
  const monitor = new SessionQuestionMonitor()
  let detach = monitor.attach(api)
  const approve = 'Allow for this session', reject = 'Deny'
  const question = 'Allow the agent to directly control your keyboard and mouse?'
  const q = { id: 'cua-system-input', question, detail: 'Scope', options: [{ label: approve }, { label: reject }],
    intent: { kind: 'approval', approve, reject, display: { detail: { en: 'Scope' } } } }
  const request = { rpcId: 'rpc', payload: { type: 'question/requested', sessionId: 's', questions: [q] } }
  const id = () => monitor.list('s')?.requests[0]?.questions[0]?.id
  try {
    api.push(request)
    await waitFor(() => !!id())
    const old = [{ id: id()!, selected: ['仅本会话允许'] }]
    let finish!: () => void
    api.responseGate = new Promise<void>(resolve => { finish = resolve })
    const late = monitor.answer('s', 'rpc', old)
    api.push({ rpcId: 'withdraw', payload: { type: 'question/resolved',
      sessionId: 's', questionRpcId: 'rpc', outcome: 'cancelled' } })
    await waitFor(() => !id())
    detach()
    const next = new FakeQuestionApiProxy()
    detach = monitor.attach(next)
    next.push(request)
    await waitFor(() => !!id())
    const replacement = id()!
    assert.notEqual(replacement, old[0].id)
    finish()
    assert.equal(await late, 'conflict')
    assert.equal(id(), replacement)
    assert.equal(await monitor.answer('s', 'rpc', old), 'invalid')
    assert.equal(await monitor.answer('s', 'rpc', [{ id: replacement, selected: ['拒绝'] }]), 'accepted')
    assert.equal(api.responses.length, 1)
    assert.equal(next.responses.length, 1)
  } finally { detach() }
})

test('unsupported computer access prompts cannot interrupt another human question or accept an answer', async () => {
  const api = new FakeQuestionApiProxy()
  const monitor = new SessionQuestionMonitor()
  const detach = monitor.attach(api)
  try {
    api.push(requestedFrame())
    const ask = { id: 'cua-app-access', question: 'Allow access?', options: [{ label: 'Deny' }] }
    for (const [index, questions] of [
      [ask],
      [{ ...ask, intent: { kind: 'approval', approve: 'Always allow', reject: 'Deny' } }],
      [{ ...ask, id: 'cua-system-input' }, { id: 'normal', question: 'How?' }],
      [{ ...ask, id: 'future', intent: { kind: 'approval' } }],
    ].entries()) {
      api.push({ rpcId: 'access-' + index, payload: { type: 'question/requested', sessionId: 'session-1', questions } })
    }
    api.push(requestedFrame('session-2', 'after'))
    await waitFor(() => monitor.list('session-2')?.requests.length === 1)
    assert.deepEqual(monitor.list('session-1')?.requests.map(r => r.questionRpcId), ['question-rpc-1'])
    for (let i = 0; i < 4; i++) {
      assert.equal(await monitor.cancel('session-1', 'access-' + i), 'conflict')
    }
    assert.deepEqual(api.responses, [])
  } finally { detach() }
})

for (const type of ['app', 'app-remember', 'input']) {
  for (const decision of ['拒绝', '仅本会话允许']) test(`manual ${type} consent sends only ${decision} to the matching DSH question`, async () => {
    const api = new FakeQuestionApiProxy()
    const monitor = new SessionQuestionMonitor()
    const detach = monitor.attach(api)
    const app = type !== 'input', remember = type === 'app-remember'
    const id = app ? 'cua-app-access' : 'cua-system-input'
    const approve = 'Allow for this session', reject = 'Deny'
    const question = app ? 'Allow computer use to launch if needed, read, capture, and control Notes?' :
      'Allow the agent to directly control your keyboard and mouse?'
    const detail = 'Test'
    const q = { id, question, detail,
      options: [approve, reject, ...(remember ? ['Always allow', 'Always deny'] : [])].map(label => ({ label })),
      intent: { kind: 'approval', approve, reject, display: { question: { en: question }, detail: { en: detail } },
        ...(app ? { subject: { name: 'Notes', icon: 'private-icon' } } : {}),
        ...(remember ? { remember: { approve: 'Always allow', reject: 'Always deny' } } : {}) } }
    const frame = { rpcId: 'rpc', payload: { type: 'question/requested', sessionId: 's', questions: [q] } }
    try {
      api.push(frame)
      api.push(frame)
      await waitFor(() => monitor.list('s')?.requests.length === 1)
      const item = monitor.list('s')!.requests[0]!.questions[0]!
      assert.match(item.id, app ? /^link-cua-app-/ : /^link-cua-input-/)
      assert.match(item.question, app ? /Notes/ : /键盘和鼠标/)
      assert.deepEqual(item.options, [{ label: '拒绝' }, { label: '仅本会话允许' }])
      assert.doesNotMatch(JSON.stringify(item), /Always|private-icon|intent|display/)
      const answer = { id: item.id, selected: [decision] }
      assert.equal(await monitor.answer('other', 'rpc', [answer]), 'conflict')
      assert.equal(await monitor.cancel('s', 'rpc'), 'invalid')
      for (const invalid of [{ id, selected: [decision] }, { id: item.id, selected: [] },
        { id: item.id, selected: [], custom: '仅本会话允许' }, { id: item.id, selected: ['Always allow'] },
        { id: item.id, selected: ['拒绝', '仅本会话允许'] }]) {
        assert.equal(await monitor.answer('s', 'rpc', [invalid]), 'invalid')
      }
      assert.equal(api.responses.length, 0)
      assert.equal(await monitor.answer('s', 'rpc', [answer]), 'accepted')
      assert.equal(await monitor.answer('s', 'rpc', [answer]), 'conflict')
      assert.deepEqual(api.responses, [{ type: 'client-response', rpcId: 'rpc', result: { ok: true, value: {
        sessionId: 's', answer: { answers: [{ id, selected: [decision === '拒绝' ? reject : approve] }] },
      } } }])
      api.push(frame)
      await waitFor(() => monitor.list('s')?.requests.length === 1)
      assert.equal(await monitor.answer('s', 'rpc', [answer]), 'invalid')
      assert.equal(api.responses.length, 1)
    } finally { detach() }
  })
}
