import assert from 'node:assert/strict'
import test from 'node:test'
import { recommendationDraftProtection as protect } from '../dist/recommendation-quality.js'

const library = { user: '社区阅读角的借书卡还缺一个温馨提示。下一步我要把它分别改成给小朋友和家长看的两个版本。', assistant: '爱护图书，按时归还。' }
const calendar = { user: '写一句日历提醒，我稍后想改成工作日和周末两个版本。', assistant: '每周五整理桌面，清空待办。' }
const train = { user: 'Write two short Chinese tips for booking a train ticket.', assistant: '选择出发地和日期，可先查询余票。核对车次和乘车人信息后再提交订单。' }
const old = '把“每周五整理桌面，清空待办。”改成工作日和周末两个版本，分别给出。'

test('drops detailed continuations grounded exclusively in an older topic after an independent request', () => {
  assert.equal(protect('把刚才那条社区阅读角的温馨提示，分别改成给小朋友和家长看的两个版本，每版十五字以内。',
    [library, { user: 'Write two short tips for a calendar.', assistant: '点击日期即可新建日程。拖动日程可调整时间。' }]), 'unrelated-reference')
  assert.equal(protect(old, [calendar, library, train]), 'unrelated-reference')
})

test('preserves current suggestions, explicit returns, short follow-ups and shared formatting', () => {
  assert.equal(protect('请把查询余票的提示改成两步。', [calendar, train]), undefined)
  assert.equal(protect(old, [calendar, train, { user: '回到之前的日历任务，继续改成两个版本吧。', assistant: '你想区分哪两个场景？' }]), undefined)
  assert.equal(protect(old, [calendar, { user: '继续', assistant: '还需要调整吗？' }]), undefined)
  assert.equal(protect('改成工作日和周末两个版本，分别给出。', [calendar, train]), undefined)
  assert.equal(protect(old, [calendar]), undefined)
})

test('uses references to the prior answer without mistaking a reset or language choice for a continuation', () => {
  const adapt = (user) => protect(old, [calendar, { user, assistant: '你想区分哪两种场景？请告诉我。' }])
  for (const request of ['请把上一条提醒按两种情况各改一版，需要什么信息？', '把上面那条改成两版，需要什么信息？',
    '请把你写的这句话改为适合不同场合使用的两版。', 'Could you adapt the above reminder for two situations?']) {
    assert.equal(adapt(request), undefined)
  }
  for (const request of ['不要继续之前的任务。换个话题，写两条购票提示。', '请继续用中文回答，告诉我购票需要注意什么。',
    'Ignore the previous task. Please give me two tips for booking a train ticket.']) {
    assert.equal(protect(old, [calendar, { ...train, user: request }]), 'unrelated-reference')
  }
})

test('a copy of the reply is not a next message, even when the model changes line breaks', () => {
  const answer = '1. 租车前请确认费用和归还时间。\n2. 归还后检查车锁。'
  const timeline = [{ user: '请写两条租车提示。', assistant: answer }]
  assert.equal(protect(answer, timeline), 'already-delivered')
  assert.equal(protect(answer.replace('\n', ' '), timeline), 'already-delivered')
  assert.equal(protect('请把第二条改成问句。', timeline), undefined)
})

test('model entry rejects a repeated numbered answer before the multiline checks strip its list markers', async () => {
  const { prepareOfficialRecommendation } = await import('../dist/recommendation-model.js')
  const user = '请写两条租车提示。'
  const answer = '1. 租车前请确认费用和归还时间。\n2. 归还后检查车锁。'
  for (const text of [answer, answer.replace('\n', '\r\n'), answer.replace('\n', ' '), '请把第二条改成问句。']) {
    const signal = new AbortController().signal
    let calls = 0
    const llm = { async prepareCall(config) {
      return { config, async *stream() {
        calls++
        yield { type: 'block-start', blockType: 'text' }
        yield { type: 'text-delta', text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    } }
    const invoke = await prepareOfficialRecommendation(llm, async () => true)(
      { origin: { model: 'test' }, userText: user, answerText: answer }, signal)
    const result = await invoke(signal)
    assert.equal(calls, 1)
    assert.equal(result.text, text.startsWith('请把') ? text : undefined)
  }
})

test('a new topic must not turn the answer into an unsolicited memory command', () => {
  const history = [library, { user: '我在写博物馆开放通知，接下来要改成短信和公众号版。先写周三九点开馆的提醒。', assistant: '博物馆周三九点开馆。' }]
  for (const text of ['请记住：博物馆周三上午九点开馆。', '请你记住，周三开馆。', '帮我记住这个开馆时间。', 'Please remember: the museum opens on Wednesday.']) {
    assert.equal(protect(text, history), 'unconfirmed-decision', text)
  }
  assert.equal(protect('请把这条通知改成短信和公众号两个版本。', history), undefined)
  assert.equal(protect('请写一句容易记住的博物馆开馆提醒。', history), undefined)
  assert.equal(protect('请记住：周三开馆。', [{ user: '请记住开馆时间。', assistant: '周三开馆。' }]), undefined)
})

// Feed the packaged decision path, including the single-line / multiline guards.
async function offered(user, assistant, text) {
  const { prepareOfficialRecommendation } = await import('../dist/recommendation-model.js')
  const signal = new AbortController().signal
  let calls = 0
  const llm = { async prepareCall(config) {
    return { config, async *stream() {
      calls++
      yield { type: 'block-start', blockType: 'text' }
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  const invoke = await prepareOfficialRecommendation(llm, async () => true)(
    { origin: { model: 'test' }, recentTurns: [calendar], userText: user, answerText: assistant }, signal)
  const result = await invoke(signal)
  assert.equal(calls, 1)
  assert.equal(result.terminal, true)
  return result.text
}

test('current time or subject does not point back to the previous task', async () => {
  for (const user of ['不谈日历了，这次请写两条用手机购买火车票的注意事项。', '这次请写两条用手机购买火车票的注意事项。',
    '这个星期准备坐火车，请写两条购票提示。', '不要沿用上文的提醒，写两条火车购票提示。',
    'This time, give me two tips for booking train tickets.',
    'Drop the previous task. This time, write two tips for buying tickets.']) {
    assert.equal(await offered(user, train.assistant, old), undefined, user)
    assert.equal(await offered(user, train.assistant, '把查询余票的提示改成两步。'), '把查询余票的提示改成两步。', user)
  }
})

test('a clear backward reference keeps a legitimate edit even when prefixed with this time', async () => {
  for (const user of ['请把刚刚的提醒按两种情况各改一版，需要什么信息？', '请把上文的提醒按两种情况各改一版，需要什么信息？',
    '请把前文的提醒按两种情况各改一版，需要什么信息？', '这次请把上一条提醒按两种情况各改一版，需要什么信息？',
    '请把这个提醒按两种情况各改一版，需要什么信息？', '请把上文按两种情况各改一版，需要什么信息？',
    'Can you adapt what you just wrote for two different situations?']) {
    assert.equal(await offered(user, '你想区分哪两种场景？请告诉我。', old), old, user)
  }
})

const notice = '博物馆周三九点开馆。'
const command = '请记住：博物馆周三九点开馆。'
test('numbering, a second instruction and object-first phrasing cannot invent a memory request', async () => {
  for (const draft of ['1. '+command, '1. 请记住：\n博物馆周三九点开馆。', '请把这条开馆时间记住。',
    '麻烦记住，周三开馆。', '请记住这个方法。', '改成短信。\n'+command, '1. Please remember: the museum opens on Wednesday.']) {
    assert.equal(await offered('请写一条开馆通知，接下来要改成短信。', notice, draft), undefined, draft)
  }
})

test('negation, discussion and memory aids are not permission to request memory', async () => {
  for (const user of ['不要记住这个开馆时间。', '记住这个时间并不容易，请编一个口诀。', '请把这段改得容易记住。',
    '记住这个时间有什么好办法？', 'Do not remember the opening hours.']) {
    assert.equal(await offered(user, notice, '请把这条开馆时间记住。'), undefined, user)
    assert.equal(await offered(user, notice, command), undefined, user)
  }
})

test('keep contextual requests, questions, negatives and wording about memorability', async () => {
  for (const user of ['这个时间很重要，请记住开馆时间。', '请把这条开馆时间记住。', 'This is important. Please remember the opening time.']) {
    assert.equal(await offered(user, notice, command), command, user)
  }
  for (const draft of ['记住这个时间有什么好办法？', '不要记住这个开馆时间。', '请把这句话改得容易记住。',
    '请把这条提醒改成好记的口诀。', '请写一句容易记住的提醒。', '记住开馆时间并不容易，请提供助记方法。',
    'Remembering dates is hard. Can you make it rhyme?', 'Remember what we discussed?', 'Do not remember this.']) {
    assert.equal(await offered('请写一条开馆通知。', notice, draft), draft, draft)
  }
})
