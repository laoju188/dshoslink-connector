import type { TaskState } from './session-task-contract.js'
import { taskDigest, type SessionTaskIntent } from './session-task-receipts.js'

interface ParentLog {
  readonly id: string
  readonly header: { readonly id: string; readonly createdAt: number; readonly origin?: string }
  readonly inheritedEventCount: number
  read(offset: number, length?: number, options?: { signal: AbortSignal }): Promise<{ readonly events: readonly unknown[] }>
  close(): Promise<void>
}

export interface ParentTaskPersistence {
  open(sessionId: string, access: 'read', options?: { signal: AbortSignal }): Promise<ParentLog>
}

export interface ParentTaskEvidence {
  readonly messageId: string
  readonly admissionSeq: number
  readonly eventCount: number
  readonly queue?: 'pending' | 'withdrawn'
  readonly turn?: {
    readonly state: TaskState['state']
    readonly isolated: boolean
    readonly claim?: { readonly startSeq: number; readonly turn: number }
    readonly result?: { readonly answerSeq: number; readonly turnEndSeq: number; readonly text: string }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function sourceMatches(value: unknown, intent: SessionTaskIntent): boolean {
  const source = record(record(value)?.source)
  return source?.kind === 'dshos-link-task' && source.operationId === intent.operationId &&
    source.taskId === intent.childId && source.taskKind === intent.kind
}

function textMessage(value: unknown, role: 'user' | 'assistant'): string | undefined {
  const message = record(value)
  if (message?.role !== role || !Array.isArray(message.content) || message.content.length !== 1) return
  const block = record(message.content[0])
  if (block?.type === 'text' && typeof block.text === 'string') return block.text
}

export function matchesParentTaskMessage(value: unknown, intent: SessionTaskIntent, messageId: string): boolean {
  if (record(value)?.id !== messageId || !sourceMatches(value, intent)) return false
  const text = textMessage(value, 'user')
  return text !== undefined && taskDigest(text) === intent.promptDigest
}

type InboxObservation = { readonly queue: 'pending' | 'withdrawn' } | { readonly claimIndex: number }

function returnedClaimWasWithdrawn(events: readonly Record<string, unknown>[], claimIndex: number, returnedAt: number): boolean {
  const open = findClaimedTaskTurn(events.slice(0, returnedAt), claimIndex)
  const returned = record(events[returnedAt]?.data)
  const cancellation = events[returnedAt + 1], removed = record(cancellation?.data)
  const end = events[returnedAt + 2], completed = record(end?.data), reason = record(completed?.reason)
  return open?.state === 'running' && open.claim !== undefined && returned?.target === 'next-turn' &&
    returned.start === 0 && returned.removedCount === undefined && Array.isArray(returned.inserted) && returned.inserted.length === 1 &&
    cancellation?.type === 'agent/inbox/spliced' && removed?.target === 'next-turn' && removed.start === 0 &&
    removed.removedCount === 1 && removed.outcome === 'canceled' && Array.isArray(removed.inserted) && removed.inserted.length === 0 &&
    end?.type === 'turn/end' && completed?.turn === open.claim.turn && reason?.kind === 'aborted' &&
    record(reason.reason)?.kind === 'user'
}

/** Track the exact item's slot through the native queue log. */
function findTaskQueue(events: readonly Record<string, unknown>[], admittedAt: number,
  messageId: string): InboxObservation | undefined {
  let size = 0
  let position: number | undefined
  let removal: InboxObservation | undefined
  for (const [index, event] of events.entries()) {
    if (event.type === 'user/message' && record(event.data)?.id === messageId) return
    if (event.type !== 'agent/inbox/spliced') continue
    const data = record(event.data)
    if (!Array.isArray(data?.inserted)) return
    const inserted = data.inserted.map(item => record(item)?.id)
    if (inserted.some(id => typeof id !== 'string')) return
    const item = inserted.indexOf(messageId)
    if (data.target === 'next-step') {
      if (item >= 0) return // A moved or replaced item is not a verified withdrawal.
      continue
    }
    const start = data.start, count = data.removedCount ?? 0
    if (data.target !== 'next-turn' || typeof start !== 'number' || typeof count !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 0 || start + count > size) return
    if (item >= 0) {
      if (index !== admittedAt) {
        if (position === undefined && removal && 'claimIndex' in removal &&
          returnedClaimWasWithdrawn(events, removal.claimIndex, index)) return { queue: 'withdrawn' }
        return
      }
      if (position !== undefined || item !== inserted.lastIndexOf(messageId)) return
      position = start + item
    } else if (position !== undefined && position >= start) {
      if (position < start + count) {
        position = undefined
        if (count === 1 && inserted.length === 0) {
          if (data.outcome === 'canceled') removal = { queue: 'withdrawn' }
          else if (start === 0 && data.outcome === undefined) removal = { claimIndex: index }
        }
      } else position += inserted.length - count
    }
    size += inserted.length - count
  }
  return position === undefined ? removal : { queue: 'pending' }
}

const isTurnBoundary = (event: Record<string, unknown> | undefined) =>
  event?.type === 'turn/start' || event?.type === 'turn/end'

function findClaimedTaskTurn(events: readonly Record<string, unknown>[], claimIndex: number): ParentTaskEvidence['turn'] {
  const start = events[claimIndex - 1]
  const turn = record(start?.data)?.turn
  // rc.5 takes steering before the first next-turn item. Requiring the
  // exact take immediately after turn/start excludes a mixed first step.
  if (start?.type !== 'turn/start' || typeof start.seq !== 'number' || typeof turn !== 'number' ||
    !Number.isSafeInteger(turn) || turn < 1) return
  const claim = { startSeq: start.seq, turn }
  for (const event of events.slice(claimIndex + 1)) {
    const data = record(event.data)
    if (event.type === 'turn/end') {
      const reason = record(data?.reason)
      if (data?.turn === turn && reason?.kind === 'aborted' && record(reason.reason)?.kind === 'user') {
        return { claim, isolated: true, state: 'stopped' }
      }
      return
    }
    if (event.type === 'agent/inbox/spliced' && (data?.outcome === 'canceled' || data?.removedCount === undefined)) continue
    if ((event.type === 'step/start' || event.type === 'step/end') && data?.turn === turn && data.step === 1) continue
    if (event.type === 'system/message' || event.type === 'request/header') continue
    return
  }
  return { claim, isolated: true, state: 'running' }
}

function findTaskTurn(events: readonly Record<string, unknown>[], admittedAt: number, messageId: string,
  intent: SessionTaskIntent, claimedDirectly = false): ParentTaskEvidence['turn'] {
  const afterAdmission = events.slice(admittedAt + 1)
  const original = afterAdmission.findIndex(event => event.type === 'user/message' && record(event.data)?.id === messageId)
  if (original < 0 || !sourceMatches(afterAdmission[original]?.data, intent)) return
  const text = textMessage(afterAdmission[original]?.data, 'user')
  if (text === undefined || taskDigest(text) !== intent.promptDigest) return
  let boundary = original - 1
  while (boundary >= 0 && !isTurnBoundary(afterAdmission[boundary])) boundary--
  const start = afterAdmission[boundary]
  const turnNumber = record(start?.data)?.turn
  if (start?.type !== 'turn/start' || !Number.isSafeInteger(turnNumber)) return
  if (claimedDirectly && (typeof start.seq !== 'number' || typeof turnNumber !== 'number' ||
    !afterAdmission.slice(boundary + 1, original).some(event => event.type === 'step/start' &&
      record(event.data)?.turn === turnNumber && record(event.data)?.step === 1))) return
  const claim = claimedDirectly ? { startSeq: Number(start.seq), turn: Number(turnNumber) } : undefined
  const nextBoundary = afterAdmission.findIndex((event, index) => index > original && isTurnBoundary(event))
  const end = nextBoundary < 0 ? undefined : afterAdmission[nextBoundary]
  if (end && (end.type !== 'turn/end' || record(end.data)?.turn !== turnNumber)) return
  const ownTurn = afterAdmission.slice(boundary + 1, nextBoundary < 0 ? undefined : nextBoundary)
  // A claimed steering item can disappear from the inbox before a user/message
  // is appended. Such a turn is also unsafe to stop or attribute to one task.
  const isolated = ownTurn.every(event => {
    const data = record(event.data)
    if (event.type === 'agent/inbox/spliced' && data?.target === 'next-step' && Number(data.removedCount) > 0) return false
    if (event.type !== 'user/message' || event === afterAdmission[original]) return true
    const source = record(data?.source)
    return (source?.kind === 'runtime-context' && source.form === 'snapshot') ||
      (source?.kind === 'model-selection' && source.form === 'notice')
  })
  if (!end) return { state: 'running', isolated, claim }
  switch (record(record(end.data)?.reason)?.kind) {
    case 'aborted': return { state: 'stopped', isolated }
    case 'error': case 'blocked': case 'max-tokens': return { state: 'failed', isolated }
    case 'completed': {
      const answer = [...ownTurn].reverse().find(event => event.type === 'assistant/message')
      const answerText = textMessage(record(answer?.data)?.message, 'assistant')
      const result = isolated && typeof answer?.seq === 'number' && typeof end.seq === 'number' &&
        answerText !== undefined && record(answer.data)?.turn === turnNumber
        ? { answerSeq: answer.seq, turnEndSeq: end.seq, text: answerText } : undefined
      return { state: 'completed', isolated, result }
    }
    default: return { state: 'unknown', isolated }
  }
}

/** The private receipt must already identify this tagged message. An ordinary
 * prompt with the same request number or text cannot provide this evidence. */
export async function readParentTaskEvidence(persistence: ParentTaskPersistence | undefined, intent: SessionTaskIntent,
  parentCreatedAt: number, signal?: AbortSignal): Promise<ParentTaskEvidence | undefined> {
  if (intent.execution !== 'parent' || typeof persistence?.open !== 'function') return
  try {
    const options = signal ? { signal } : undefined
    const handle = await persistence.open(intent.parentSessionId, 'read', options)
    try {
      const { id, header, inheritedEventCount } = handle
      if (id !== intent.parentSessionId || header.id !== id || header.createdAt !== parentCreatedAt ||
        header.origin === 'subagent' || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) return
      // A fork may start with inherited pending items. Include them when
      // resolving a later splice's position, but never accept inherited work.
      const { events: raw } = await handle.read(0, undefined, options)
      signal?.throwIfAborted()
      if (raw.length < inheritedEventCount) return
      const events: Record<string, unknown>[] = []
      let admission: { messageId: string; index: number } | undefined
      let direct: { messageId: string; index: number } | undefined
      let returned = false
      for (const [index, rawEvent] of raw.entries()) {
        const event = record(rawEvent)
        if (event?.seq !== index) return
        events.push(event)
        if (index < inheritedEventCount) continue
        if (intent.kind === 'role' && event.type === 'user/message' &&
          record(record(event.data)?.source)?.delivery === 'step' && sourceMatches(event.data, intent)) {
          const id = record(event.data)?.id
          if (direct || typeof id !== 'string' || !matchesParentTaskMessage(event.data, intent, id)) return
          direct = { messageId: id, index }
        }
        if (event.type !== 'agent/inbox/spliced') continue
        const data = record(event.data)
        if (!Array.isArray(data?.inserted)) continue
        for (const item of data.inserted) {
          if (!sourceMatches(item, intent)) continue
          const id = record(item)?.id
          if (data.target !== 'next-turn' || typeof id !== 'string' ||
            !matchesParentTaskMessage(item, intent, id)) return
          if (admission) {
            if (returned || id !== admission.messageId) return
            returned = true
            continue
          }
          admission = { messageId: id, index }
        }
      }
      if (direct) {
        if (admission) return
        const turn = findTaskTurn(events, inheritedEventCount - 1, direct.messageId, intent, true)
        if (turn) return { messageId: direct.messageId, admissionSeq: direct.index, eventCount: events.length, turn }
        return
      }
      if (!admission) return
      const { messageId, index } = admission
      const turn = findTaskTurn(events, index, messageId, intent)
      const inbox = turn ? undefined : findTaskQueue(events, index, messageId)
      return { messageId, admissionSeq: index, eventCount: events.length,
        turn: inbox && 'claimIndex' in inbox ? findClaimedTaskTurn(events, inbox.claimIndex) : turn,
        queue: inbox && 'queue' in inbox ? inbox.queue : undefined }
    } finally { await handle.close() }
  } catch { return }
}
