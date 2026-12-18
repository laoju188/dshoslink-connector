import { createHash, randomUUID } from 'node:crypto'

// DSH asks these questions on the human-answer channel, separate from tool approvals.
type ComputerUsePrompt = { kind: 'application'; name: string } | { kind: 'system-input' }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// dsh-v0.3.0-rc.3 and rc.4, cua/src/first-use.ts: match both exact host-only detail strings
// (standard and macOS) without shipping a second copy of the introduction.
const introductionDetails = new Set([
  'c0c0d8f4ac0acddf8f7242a79b4d2b770d4a75392b65b817eb12740d7b09035b',
  'aae82fdd28e57d39667bcd24c8d584d7e762f72435133449b133312ac12daaa7',
])

function isIntroduction(q: Record<string, unknown>): boolean {
  return q.id === 'cua-first-use' && q.intent === undefined && q.multiSelect !== true
    && q.question === 'New feature: computer use' && typeof q.detail === 'string'
    && Array.isArray(q.options) && q.options.length === 1 && record(q.options[0])
    && q.options[0].label === 'Got it'
    && introductionDetails.has(createHash('sha256').update(q.detail).digest('hex'))
}

function isConsent(value: unknown): boolean {
  return record(value) && (value.id === 'cua-app-access' || value.id === 'cua-system-input'
    || (typeof value.id === 'string' && value.id.startsWith('link-cua-'))
    || (record(value.intent) && value.intent.kind === 'approval'))
}

// Undefined means an ordinary question batch. Null leaves unfamiliar or mixed approvals with DSH.
export function computerUsePrompt(questions: unknown): ComputerUsePrompt | null | undefined {
  if (!Array.isArray(questions)) return undefined
  if (questions.some(q => record(q) && isIntroduction(q))) return null
  if (!questions.some(isConsent)) return undefined
  const q: unknown = questions[0]
  if (questions.length !== 1 || !record(q) || !record(q.intent) || q.intent.kind !== 'approval'
    || !Array.isArray(q.options) || q.multiSelect === true || typeof q.question !== 'string'
    || typeof q.detail !== 'string' || !q.detail.trim() || !record(q.intent.display)
    || q.intent.approve !== 'Allow for this session' || q.intent.reject !== 'Deny') return null
  const labels = ['Allow for this session', 'Deny']
  const { remember, subject } = q.intent
  if (remember !== undefined) {
    if (!record(remember) || remember.approve !== 'Always allow' || remember.reject !== 'Always deny') return null
    labels.push('Always allow', 'Always deny')
  }
  if (q.options.length !== labels.length || !q.options.every((option: unknown, i: number) =>
    record(option) && option.label === labels[i] && Object.keys(option).length === 1)) return null
  if (q.id === 'cua-system-input' && subject === undefined && remember === undefined
    && q.question === 'Allow the agent to directly control your keyboard and mouse?') return { kind: 'system-input' }
  if (q.id !== 'cua-app-access' || !record(subject) || typeof subject.name !== 'string') return null
  const { name } = subject
  if (!name || name.trim() !== name || name.length > 128 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
    || q.question !== `Allow computer use to launch if needed, read, capture, and control ${name}?`) return null
  return { kind: 'application', name }
}

// Only the phone receives this transient ID. A reattached monitor cannot accept an old decision.
export function phoneConsent(prompt: ComputerUsePrompt, previousId?: string) {
  const app = prompt.kind === 'application'
  const prefix = app ? 'link-cua-app-' : 'link-cua-input-'
  return Object.freeze({
    id: previousId?.startsWith(prefix) ? previousId : prefix + randomUUID(),
    header: '自动电脑操作',
    question: app ? `允许 DSH 在本会话操作「${prompt.name}」吗？` : '允许 DSH 在本会话直接控制电脑键盘和鼠标吗？',
    detail: app ? '允许后，DSH 可按需启动该应用、读取内容、截取画面并执行操作。授权持续到本会话结束。'
      : '允许后，DSH 可直接输入按键、移动和点击鼠标，可能打断电脑上的操作。关闭会话或重启 DSH 后失效。',
    options: Object.freeze([Object.freeze({ label: '拒绝' }), Object.freeze({ label: '仅本会话允许' })]),
    multiSelect: false,
  })
}
