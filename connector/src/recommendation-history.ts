import type { Context } from '@deepseek-ai/cordis'
import { hostServiceIdentity } from './artifact-session-authority.js'
import type { ParentTaskPersistence } from './session-task-parent.js'
import type { HistoryFallback, RecommendationHistoryObservation } from './recommendation-observation.js'

export interface RecommendationExchange {
  readonly user: string
  readonly assistant: string
  readonly userCutAt?: number
}

export interface RecommendationTurnText {
  readonly number: number
  userMessages: number
  userText?: string
  answerText?: string
  otherPrompts?: boolean
}

export const RECOMMENDATION_HISTORY_PAGE = 51
export const RECOMMENDATION_HISTORY_SCAN_LIMIT = 816
export const RECOMMENDATION_MAX_HISTORY_BYTES = 7200
const MAX_PRIOR_TURNS = 3
const MAX_EARLIER_USER_CHARS = 900
const MAX_EARLIER_ANSWER_CHARS = 480
const MAX_STORED_BYTES = 32 * 1024 * 1024

type EarlierExchange = RecommendationExchange & { readonly number: number }

export interface RecommendationHistory {
  readonly exchanges: readonly RecommendationExchange[]
  readonly observation: RecommendationHistoryObservation
}

interface SessionHeader { readonly id: string; readonly createdAt: number; readonly origin?: string }
interface EventWindow {
  readonly session: SessionHeader
  readonly inheritedEventCount: number
  readonly startSeq: number
  readonly endSeq: number
  readonly events: readonly unknown[]
}
interface SessionQuery {
  readEvent(request: { sessionId: string; seq: number; before: number }, signal: AbortSignal): Promise<EventWindow>
}
interface ReadablePersistence extends ParentTaskPersistence {
  stat?(id: string, options: { signal: AbortSignal }): Promise<{
    readonly header: SessionHeader
    readonly revision: string
    readonly sizeBytes?: number
  } | undefined>
}
interface HistoryPage {
  readonly events: readonly unknown[]
  readonly inherited: number
}
interface HistoryScan {
  readonly turns: readonly EarlierExchange[]
  readonly inspectedEvents: number
  readonly limited: boolean
}
type StoredMiss = 'stored-unavailable' | 'stored-window-incomplete' | 'stored-size-limit'

export function recommendationRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function boundedText(message: Record<string, unknown>): string | undefined {
  if (!Array.isArray(message.content)) return
  let result = ''
  for (const raw of message.content) {
    const part = recommendationRecord(raw)
    if (part?.type !== 'text' || typeof part.text !== 'string') continue
    if (result.length + part.text.length > 4000) return
    result += part.text
  }
  return result.trim() || undefined
}

export function collectRecommendationText(turn: RecommendationTurnText, type: unknown,
  data: Record<string, unknown>, surfaceOp: unknown): void {
  if (type === 'user/message') {
    const source = recommendationRecord(data.source)?.kind
    // rc.5 puts these host-generated notices on the user surface of a
    // normal turn. Ignore their content without invalidating its real prompt.
    if (data.role === 'user' && (source === 'runtime-context' || source === 'agent-instructions' ||
      source === 'skill-catalog' || source === 'time-context')) return
    if (source !== 'user' || data.role !== 'user') { turn.otherPrompts = true; return }
    turn.userMessages++
    if (turn.userMessages !== 1) return
    const text = boundedText(data)
    // A desktop expert's structured chip is serialized into the native user
    // message. Exclude the whole wrapper instead of forwarding its instructions.
    if (text && !/^请按「[^\r\n]+」的角色处理以下请求。\r?\n[\s\S]*?\r?\n以下是我的请求：\r?\n/u.test(text)) turn.userText = text
  } else if (type === 'assistant/message') {
    if (data.turn !== turn.number) return
    const message = recommendationRecord(data.message)
    turn.answerText = surfaceOp === 'append' && data.interrupted !== true && message?.role === 'assistant' &&
      recommendationRecord(message.source)?.kind === 'model' && Array.isArray(message.content) &&
      !message.content.some(block => recommendationRecord(block)?.type === 'tool-call')
      ? boundedText(message) : undefined
  } else if (type === 'step/start' || type === 'tool/call' || type === 'tool/result') {
    turn.answerText = undefined
  }
}

export function visibleExchange(turn: RecommendationTurnText): RecommendationExchange | undefined {
  if (!turn.otherPrompts && turn.userMessages === 1 && turn.userText && turn.answerText) {
    return { user: turn.userText, assistant: turn.answerText }
  }
}

function excerpt(text: string, limit: number): string {
  const characters = [...text]
  if (characters.length <= limit) return text
  const tail = Math.floor(limit / 3)
  return characters.slice(0, limit - tail - 1).join('') + '…' + characters.slice(-tail).join('')
}

async function scanHistory(beforeSeq: number, currentTurn: number, current: () => boolean,
  load: (offset: number, count: number) => Promise<HistoryPage | undefined>,
  inherited?: number): Promise<HistoryScan | undefined> {
  const turns: EarlierExchange[] = []
  const floor = Math.max(0, beforeSeq - RECOMMENDATION_HISTORY_SCAN_LIMIT)
  let inspectedEvents = 0
  let completedTurn: number | undefined
  let buffered: { type: unknown; data: Record<string, unknown>; surfaceOp: unknown }[] = []
  const finish = (limited = false): HistoryScan => {
    turns.reverse()
    while (turns.length && Buffer.byteLength(JSON.stringify(turns)) > RECOMMENDATION_MAX_HISTORY_BYTES) turns.shift()
    return { turns, inspectedEvents, limited }
  }
  for (let cursor = beforeSeq; cursor > Math.max(floor, inherited ?? 0) && current();) {
    const offset = Math.max(floor, inherited ?? 0, cursor - RECOMMENDATION_HISTORY_PAGE)
    const page = await load(offset, cursor - offset)
    if (!current() || !page || page.events.length !== cursor - offset ||
      (inherited !== undefined && inherited !== page.inherited)) return
    inherited = page.inherited
    if (page.events.some((event, index) => recommendationRecord(event)?.seq !== offset + index)) return
    for (let index = page.events.length - 1; index >= 0; index--) {
      if (offset + index < inherited) return finish()
      const event = recommendationRecord(page.events[index])!
      const data = recommendationRecord(event.data)
      inspectedEvents++
      if (event.surfaceOp === 'replace' || (event.type === 'user/message' &&
        recommendationRecord(data?.source)?.kind === 'compact-checkpoint')) return finish()
      if (event.type === 'turn/end') {
        const n = data?.turn
        completedTurn = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 &&
          n < (turns.at(-1)?.number ?? currentTurn) && recommendationRecord(data?.reason)?.kind === 'completed' ? n : undefined
        buffered = []
      } else if (event.type === 'turn/start') {
        if (completedTurn === undefined || data?.turn !== completedTurn) { completedTurn = undefined; buffered = []; continue }
        const turn: RecommendationTurnText = { number: completedTurn, userMessages: 0 }
        for (const item of buffered.reverse()) collectRecommendationText(turn, item.type, item.data, item.surfaceOp)
        const completed = visibleExchange(turn)
        if (completed) {
          const user = excerpt(completed.user, MAX_EARLIER_USER_CHARS)
          const head = MAX_EARLIER_USER_CHARS - Math.floor(MAX_EARLIER_USER_CHARS / 3) - 1
          const userCutAt = user === completed.user ? undefined : [...completed.user].slice(0, head).join('').length
          turns.push({ number: turn.number, user, ...(userCutAt === undefined ? {} : { userCutAt }),
            assistant: excerpt(completed.assistant, MAX_EARLIER_ANSWER_CHARS) })
          if (turns.length === MAX_PRIOR_TURNS || turn.number === 1) return finish()
        }
        completedTurn = undefined
        buffered = []
      } else if (completedTurn !== undefined) {
        if ((event.type === 'assistant/message' || event.type === 'user/message') && data) {
          buffered.push({ type: event.type, data, surfaceOp: event.surfaceOp })
        } else if (event.type === 'step/start' || event.type === 'tool/call' || event.type === 'tool/result') {
          buffered.push({ type: event.type, data: {}, surfaceOp: event.surfaceOp })
        }
      }
    }
    cursor = offset
  }
  if (current()) return finish(floor > (inherited ?? 0))
}

function sameSession(header: SessionHeader, inherited: number, id: string, createdAt: number): boolean {
  return header.id === id && header.createdAt === createdAt && header.origin !== 'subagent' &&
    Number.isSafeInteger(inherited) && inherited >= 0
}

async function readStored(ctx: Pick<Context, 'get'>, sessionId: string, createdAt: number,
  beforeSeq: number, currentTurn: number, signal: AbortSignal, current: () => boolean): Promise<HistoryScan | StoredMiss> {
  const persistence = ctx.get('sessionPersistence') as ReadablePersistence | undefined
  if (typeof persistence?.open !== 'function') return 'stored-unavailable'
  const identity = hostServiceIdentity(persistence)
  const check = () => current() && hostServiceIdentity(ctx.get('sessionPersistence')) === identity
  const initial = await persistence.stat?.(sessionId, { signal })
  if (!check() || (initial && !sameSession(initial.header, 0, sessionId, createdAt))) return 'stored-unavailable'
  if (initial?.sizeBytes !== undefined && initial.sizeBytes > MAX_STORED_BYTES) return 'stored-size-limit'
  const handle = await persistence.open(sessionId, 'read', { signal })
  try {
    if (!check() || handle.id !== sessionId || !sameSession(handle.header, handle.inheritedEventCount, sessionId, createdAt)) {
      return 'stored-unavailable'
    }
    const inherited = handle.inheritedEventCount
    const scanned = await scanHistory(beforeSeq, currentTurn, check, async (offset, count) => ({
      inherited, events: (await handle.read(offset, count, { signal })).events,
    }), inherited)
    if (!check()) return 'stored-unavailable'
    const latest = initial ? await persistence.stat?.(sessionId, { signal }) : undefined
    if (!check() || (initial && (latest?.revision !== initial.revision ||
      !sameSession(latest.header, inherited, sessionId, createdAt)))) return 'stored-window-incomplete'
    return scanned ?? 'stored-window-incomplete'
  } finally { await handle.close() }
}

export function currentOnlyHistory(fallback: HistoryFallback): RecommendationHistory {
  return { exchanges: [], observation: { source: 'current-only', fallback, selectedTurnOffsets: [0] } }
}

function selectedHistory(scan: HistoryScan, currentTurn: number, source: 'stored' | 'live',
  fallback: HistoryFallback): RecommendationHistory {
  const { turns, inspectedEvents, limited } = scan
  if (!turns.length) return { exchanges: [], observation: { source: 'current-only',
    fallback: limited ? 'scan-limit' : 'no-eligible-turn', selectedTurnOffsets: [0], inspectedEvents } }
  return { exchanges: turns.map(({ user, assistant, userCutAt }) =>
    ({ user, assistant, ...(userCutAt === undefined ? {} : { userCutAt }) })),
    observation: { source, fallback: limited ? 'scan-limit' : fallback, inspectedEvents,
      selectedTurnOffsets: [...turns.map(turn => turn.number - currentTurn), 0] } }
}

/** Read backward until recent complete turns are found or the bounded scan ends.
 * Restart from the same cursor on the live source if persistence has not caught up. */
export async function readRecommendationHistory(ctx: Pick<Context, 'get'>, sessionId: string, createdAt: number,
  beforeSeq: number, currentTurn: number, signal: AbortSignal, isCurrent: () => boolean): Promise<RecommendationHistory> {
  const current = () => !signal.aborted && isCurrent()
  if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || currentTurn <= 1) return currentOnlyHistory('no-prior-turn')
  if (!current()) return currentOnlyHistory(signal.aborted ? 'deadline' : 'live-unavailable')
  const stored = await readStored(ctx, sessionId, createdAt, beforeSeq, currentTurn, signal, current).catch(() => 'stored-unavailable' as const)
  if (!current()) return currentOnlyHistory(signal.aborted ? 'deadline' : 'live-unavailable')
  if (typeof stored !== 'string') return selectedHistory(stored, currentTurn, 'stored', 'none')
  if (stored === 'stored-size-limit') return currentOnlyHistory(stored)
  const query = ctx.get('sessionQuery') as SessionQuery | undefined
  if (typeof query?.readEvent !== 'function') return currentOnlyHistory('live-unavailable')
  const identity = hostServiceIdentity(query)
  const check = () => current() && hostServiceIdentity(ctx.get('sessionQuery')) === identity
  const scanned = await scanHistory(beforeSeq, currentTurn, check, async (offset, count) => {
    const seq = offset + count - 1
    const window = await query.readEvent({ sessionId, seq, before: count - 1 }, signal).catch(() => undefined)
    if (!window || !sameSession(window.session, window.inheritedEventCount, sessionId, createdAt) ||
      window.startSeq !== offset || window.endSeq !== seq) return
    return { events: window.events, inherited: window.inheritedEventCount }
  })
  return scanned ? selectedHistory(scanned, currentTurn, 'live', stored) :
    currentOnlyHistory(signal.aborted ? 'deadline' : 'live-unavailable')
}
