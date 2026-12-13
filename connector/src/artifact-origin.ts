import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { hostServiceIdentity, isArtifactSessionLease, type ArtifactSessionLease } from './artifact-session-authority.js'
import type { ArtifactOperation } from './artifact-work.js'
import { decodeArtifactSource } from './artifact-source.js'
import { readParentTaskEvidence, type ParentTaskPersistence } from './session-task-parent.js'
import { taskDigest, type SessionTaskReceipts, type SessionTaskScope } from './session-task-receipts.js'
import { artifactAnswerTextReference } from './session-content.js'
import { artifactOpeningMarker } from './artifact-editorial.js'

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const seq = z.number().int().nonnegative()
const anchorSchema = z.strictObject({
  workspaceId: z.union([id, z.literal('')]), sessionId: id, sessionCreatedAt: seq, turn: seq.positive(),
  answerSeq: seq, turnEndSeq: seq, answerMessageId: id, answerDigest: digest,
})
const baseSchema = z.strictObject({ version: id, sourceDigest: digest })
const taskOriginSchema = anchorSchema.extend({
  taskKind: z.enum(['artifact-create', 'artifact-revise']), taskChildId: id, taskMessageId: id,
  taskResult: z.strictObject({ answerSeq: seq, turnEndSeq: seq, answerDigest: digest, sourceDigest: digest }).optional(),
  baseVersion: baseSchema.optional(),
})
const layoutOriginSchema = anchorSchema.extend({
  originKind: z.literal('desktop-layout'), sourceDigest: digest, baseVersion: baseSchema.optional(),
})
const originSchema = z.union([taskOriginSchema, layoutOriginSchema])

export type ArtifactAnswerAnchor = z.infer<typeof anchorSchema>
export type ArtifactOrigin = z.infer<typeof originSchema>
export interface ArtifactDisplayAnchor {
  readonly answerBlockIndex: number
  readonly answerRevision: string
}

export function sameArtifactAnswer(actual: ArtifactAnswerAnchor, expected: ArtifactAnswerAnchor): boolean {
  return actual.workspaceId === expected.workspaceId && actual.sessionId === expected.sessionId &&
    actual.sessionCreatedAt === expected.sessionCreatedAt && actual.turn === expected.turn &&
    actual.answerSeq === expected.answerSeq && actual.turnEndSeq === expected.turnEndSeq &&
    actual.answerMessageId === expected.answerMessageId && actual.answerDigest === expected.answerDigest
}

interface Coordinates { readonly answerSeq: number; readonly turnEndSeq: number }
interface AnswerSelection { readonly answerMessageId: string; readonly answerRevision?: string }
interface AnswerEvidence {
  readonly anchor: Readonly<ArtifactAnswerAnchor>
  readonly display: ArtifactDisplayAnchor
  readonly text: readonly string[]
  readonly openingMarker?: string
}
interface StoredHandle {
  readonly id: string
  readonly header: { readonly id: string; readonly createdAt: number; readonly origin?: string }
  readonly inheritedEventCount: number
  read(offset: number, length: number, options?: { signal: AbortSignal }): Promise<{ readonly events: readonly unknown[] }>
  close(): Promise<void>
}
interface Persistence {
  open(sessionId: string, access: 'read', options?: { signal: AbortSignal }): Promise<StoredHandle>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

async function findAnswer(handle: StoredHandle, asOfSeq: number, target: AnswerSelection, check: () => void,
  options?: { signal: AbortSignal }): Promise<Coordinates | undefined> {
  let completed: { turn: unknown; seq: number } | undefined
  for (let end = asOfSeq + 1; end > handle.inheritedEventCount;) {
    const start = Math.max(handle.inheritedEventCount, end - 64)
    const { events } = await handle.read(start, end - start, options)
    check()
    for (let index = events.length - 1; index >= 0; index--) {
      const event = record(events[index])
      const data = record(event?.data)
      if (!event || event.seq !== start + index) return
      if (event.type === 'turn/start') completed = undefined
      if (event.type === 'turn/end') completed = record(data?.reason)?.kind === 'completed'
        ? { turn: data?.turn, seq: event.seq } : undefined
      // Phone conversation pages use String(seq); desktop uses the host message ID.
      // A display ID only selects an answer alongside its exact text revision.
      if (event.type === 'assistant/message' && (record(data?.message)?.id === target.answerMessageId ||
        (target.answerRevision !== undefined && String(event.seq) === target.answerMessageId))) {
        if (completed && completed.turn === data?.turn) return { answerSeq: event.seq, turnEndSeq: completed.seq }
        return
      }
    }
    end = start
  }
}

async function readOpeningMarker(handle: StoredHandle, answerSeq: number, turn: number,
  answer: string, check: () => void, options?: { signal: AbortSignal }): Promise<string | undefined> {
  const start = Math.max(handle.inheritedEventCount, answerSeq - 64)
  const { events } = await handle.read(start, answerSeq - start, options)
  check()
  let question: string | undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = record(events[index]), data = record(event?.data)
    if (event?.seq !== start + index) return
    if (event.type === 'turn/start') return data?.turn === turn && question ? artifactOpeningMarker(question, answer) : undefined
    if (event.type !== 'user/message') continue
    // The host emits its own context message between the user's prompt and the model.
    const source = record(data?.source)
    if (source?.kind === 'runtime-context') continue
    const nativeRole = source?.kind === 'dshos-link-task' && source.delivery === 'step' && source.taskKind === 'role' &&
      typeof source.operationId === 'string' && typeof source.taskId === 'string'
    if (question || data?.role !== 'user' || (source?.kind !== 'user' && !nativeRole) ||
      (data.turn !== undefined && data.turn !== turn) || !Array.isArray(data.content)) return
    question = data.content.flatMap(value => {
      const block = record(value)
      return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
    }).join('\n')
  }
}

/** Read only through the public persisted handle. Live projections and inherited replies do not prove origin. */
export async function readArtifactAnswer(ctx: Pick<Context, 'get'>, lease: ArtifactSessionLease,
  coordinates: Coordinates, signal?: AbortSignal): Promise<Readonly<ArtifactAnswerAnchor> | undefined> {
  return (await readArtifactAnswerEvidence(ctx, lease, coordinates, signal))?.anchor
}

export async function readArtifactAnswerEvidence(ctx: Pick<Context, 'get'>, lease: ArtifactSessionLease,
  target: Coordinates | AnswerSelection, signal?: AbortSignal, includeOpeningMarker = false): Promise<AnswerEvidence | undefined> {
  if (!isArtifactSessionLease(lease)) return
  const persistence = ctx.get('sessionPersistence') as Persistence | undefined
  if (typeof persistence?.open !== 'function') return
  try {
    const expectedPersistence = hostServiceIdentity(persistence)
    const check = () => {
      signal?.throwIfAborted()
      lease.assertCurrent()
      if (hostServiceIdentity(ctx.get('sessionPersistence')) !== expectedPersistence) throw Error('artifact_source_host_changed')
    }
    check()
    const options = signal ? { signal } : undefined
    const handle = await persistence.open(lease.sessionId, 'read', options)
    let result: AnswerEvidence | undefined
    try {
      check()
      const { header, inheritedEventCount } = handle
      if (handle.id !== lease.sessionId || header.id !== lease.sessionId || header.createdAt !== lease.sessionCreatedAt ||
        header.origin === 'subagent' || !seq.safeParse(inheritedEventCount).success) return
      const coordinates = 'answerSeq' in target ? target : await findAnswer(handle, lease.asOfSeq, target, check, options)
      if (!coordinates) return
      const { answerSeq, turnEndSeq } = coordinates
      if (!seq.safeParse(answerSeq).success || !seq.safeParse(turnEndSeq).success ||
        answerSeq < inheritedEventCount || answerSeq >= turnEndSeq) return
      const answer = record((await handle.read(answerSeq, 1, options)).events[0])
      check()
      const completed = record((await handle.read(turnEndSeq, 1, options)).events[0])
      check()
      const answerData = record(answer?.data), completion = record(completed?.data), message = record(answerData?.message)
      if (answer?.seq !== answerSeq || answer.type !== 'assistant/message' || answer.surfaceOp !== 'append' ||
        answerData?.interrupted !== undefined || message?.role !== 'assistant' || record(message.source)?.kind !== 'model' ||
        !Array.isArray(message.content) || message.content.some(block => record(block)?.type === 'tool-call') ||
        !message.content.some(block => {
          const content = record(block)
          return content?.type === 'text' && typeof content.text === 'string' && content.text.trim().length > 0
        }) || completed?.seq !== turnEndSeq || completed.type !== 'turn/end' || record(completion?.reason)?.kind !== 'completed' ||
        completion?.turn !== answerData?.turn) return
      // A completed turn can contain interim replies. Keep reads bounded while verifying the selected final answer.
      for (let offset = answerSeq + 1; offset < turnEndSeq;) {
        const length = Math.min(64, turnEndSeq - offset)
        const { events } = await handle.read(offset, length, options)
        check()
        if (events.length !== length || events.some((value, index) => {
          const event = record(value)
          return event?.seq !== offset + index ||
            ['assistant/message', 'step/start', 'tool/call', 'tool/result', 'turn/start', 'turn/end'].includes(String(event.type))
        })) return
        offset += length
      }
      const parsed = anchorSchema.safeParse({
        workspaceId: lease.workspaceId, sessionId: lease.sessionId, sessionCreatedAt: header.createdAt,
        turn: answerData?.turn, answerSeq, turnEndSeq, answerMessageId: message.id,
        answerDigest: taskDigest(JSON.stringify(message.content)),
      })
      const display = artifactAnswerTextReference(lease.sessionId, answer)
      if (!('answerSeq' in target) && target.answerRevision !== undefined && display?.answerRevision !== target.answerRevision) return
      if (parsed.success && display) {
        const text = message.content.flatMap(value => {
          const block = record(value)
          return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
        })
        const openingMarker = includeOpeningMarker && text[0] !== undefined
          ? await readOpeningMarker(handle, answerSeq, parsed.data.turn, text[0], check, options) : undefined
        result = { anchor: Object.freeze(parsed.data), display, text, ...(openingMarker ? { openingMarker } : {}) }
      }
    } finally { await handle.close() }
    check()
    return result
  } catch { return }
}

/** Scope the accepted intent to this answer and target version, alongside other approved input. */
export function artifactBoundInputDigest(anchor: ArtifactAnswerAnchor,
  target: Pick<ArtifactOperation, 'artifactId' | 'version' | 'templateVersion'>, optionsDigest: string,
  baseVersion?: Readonly<z.infer<typeof baseSchema>>): string {
  const normalized = anchorSchema.parse(anchor)
  return taskDigest(JSON.stringify(['artifact-origin-v1', normalized, target.artifactId, target.version,
    target.templateVersion, digest.parse(optionsDigest), ...(baseVersion ? [baseSchema.parse(baseVersion)] : [])]))
}

export interface ArtifactOriginProof { readonly origin: Readonly<ArtifactOrigin> }
const proofs = new WeakMap<ArtifactOriginProof, { readonly operation: string; readonly current: () => boolean }>()

function operationKey(operation: ArtifactOperation): string {
  return JSON.stringify([operation.ownerScope, operation.operationId, operation.artifactId, operation.version,
    operation.templateVersion, operation.originalInputDigest])
}

/** Associate an exact already-accepted receipt and durable source. This path never submits a task. */
export async function proveArtifactOrigin(ctx: Pick<Context, 'get'>, lease: ArtifactSessionLease,
  operation: ArtifactOperation, anchor: ArtifactAnswerAnchor, receipts: SessionTaskReceipts,
  intent: { kind: z.infer<typeof taskOriginSchema>['taskKind']; optionsDigest: string; promptDigest: string;
    baseVersion?: ArtifactOrigin['baseVersion'] },
  signal?: AbortSignal): Promise<ArtifactOriginProof | undefined> {
  try {
    if (!isArtifactSessionLease(lease) || lease.ownerScope !== operation.ownerScope) return
    const expected = anchorSchema.parse(anchor)
    const operationAtOpen = operationKey(operation)
    const { kind, optionsDigest, promptDigest, baseVersion } = intent
    const { operationId, originalInputDigest } = operation
    if (artifactBoundInputDigest(expected, operation, optionsDigest, baseVersion) !== originalInputDigest) return
    const { accountBindingId, computerId, pairingId } = lease.identity
    const taskScope: SessionTaskScope = Object.freeze({ accountBindingId, computerId, bindingId: pairingId,
      workspaceId: lease.workspaceId, parentSessionId: lease.sessionId })
    const store = ctx.get('sessionPersistence') as ParentTaskPersistence | undefined
    const persistence = hostServiceIdentity(store)
    const accepted = () => receipts.acceptedArtifact(taskScope, operationId, kind, originalInputDigest, promptDigest)
    lease.assertCurrent()
    const task = accepted()
    if (!task) return
    const actual = await readArtifactAnswer(ctx, lease, expected, signal)
    if (!actual || !sameArtifactAnswer(actual, expected) || operationAtOpen !== operationKey(operation)) return
    let taskResult: z.infer<typeof taskOriginSchema>['taskResult']
    if (task.execution === 'parent') {
      if ((kind === 'artifact-revise') !== (baseVersion !== undefined) || baseVersion?.version === operation.version) return
      const parent = receipts.acceptedTask(taskScope, 'artifact', operationId)
      if (!parent || parent.parentCreatedAt !== lease.sessionCreatedAt) return
      const evidence = await readParentTaskEvidence(store, parent, lease.sessionCreatedAt, signal)
      const result = evidence?.turn?.result
      if (!result || evidence?.messageId !== task.messageId || evidence.admissionSeq <= expected.turnEndSeq) return
      const [answer, source] = [await readArtifactAnswer(ctx, lease, result, signal),
        decodeArtifactSource(Buffer.from(result.text))]
      if (!answer || !source) return
      taskResult = { answerSeq: result.answerSeq, turnEndSeq: result.turnEndSeq,
        answerDigest: answer.answerDigest, sourceDigest: taskDigest(JSON.stringify(source)) }
    } else if (baseVersion) return
    const current = () => {
      try {
        signal?.throwIfAborted()
        lease.assertCurrent()
        const receipt = accepted()
        return hostServiceIdentity(ctx.get('sessionPersistence')) === persistence &&
          receipt?.childId === task.childId && receipt.messageId === task.messageId && receipt.execution === task.execution
      } catch { return false }
    }
    if (!current()) return
    const origin = taskOriginSchema.parse({ ...expected, taskKind: kind, taskChildId: task.childId, taskMessageId: task.messageId,
      ...(taskResult ? { taskResult } : {}), ...(baseVersion ? { baseVersion } : {}) })
    if (origin.taskResult) Object.freeze(origin.taskResult)
    if (origin.baseVersion) Object.freeze(origin.baseVersion)
    const proof = Object.freeze({ origin: Object.freeze(origin) })
    proofs.set(proof, { operation: operationAtOpen, current })
    return proof
  } catch { return }
}

export async function proveDesktopArtifactOrigin(ctx: Pick<Context, 'get'>, lease: ArtifactSessionLease,
  anchor: ArtifactAnswerAnchor, operation: ArtifactOperation, sourceDigest: string, baseVersion: z.infer<typeof baseSchema> | undefined,
  signal: AbortSignal, optionsDigest = sourceDigest): Promise<ArtifactOriginProof | undefined> {
  if (operation.ownerScope !== lease.ownerScope ||
    artifactBoundInputDigest(anchor, operation, optionsDigest, baseVersion) !== operation.originalInputDigest) return
  const operationAtOpen = operationKey(operation)
  const actual = await readArtifactAnswer(ctx, lease, anchor, signal)
  if (!actual || !sameArtifactAnswer(actual, anchor)) return
  const origin = layoutOriginSchema.parse({ ...actual, originKind: 'desktop-layout', sourceDigest,
    ...(baseVersion ? { baseVersion } : {}) })
  if (origin.baseVersion) Object.freeze(origin.baseVersion)
  const proof = Object.freeze({ origin: Object.freeze(origin) })
  proofs.set(proof, { operation: operationAtOpen, current: () => {
    try { signal.throwIfAborted(); lease.assertCurrent(); return true } catch { return false }
  } })
  return proof
}

export function artifactOriginSourceDigest(origin: ArtifactOrigin): string | undefined {
  return 'originKind' in origin ? origin.sourceDigest : origin.taskResult?.sourceDigest
}

export function artifactOriginForCommit(proof: ArtifactOriginProof, operation: ArtifactOperation, sourceDigest: string): string | undefined {
  const issued = proofs.get(proof)
  const expected = artifactOriginSourceDigest(proof.origin)
  if (issued?.operation === operationKey(operation) && issued.current() &&
    (expected === undefined || expected === sourceDigest)) return JSON.stringify(proof.origin)
}

export function parseArtifactOrigin(text: string): ArtifactOrigin | undefined {
  try {
    const result = originSchema.parse(JSON.parse(text))
    if (result.answerSeq >= result.turnEndSeq || JSON.stringify(result) !== text) return
    if ('originKind' in result) return result
    if (result.taskResult) {
      if ((result.taskKind === 'artifact-revise') !== (result.baseVersion !== undefined) ||
        result.taskResult.answerSeq <= result.turnEndSeq || result.taskResult.turnEndSeq <= result.taskResult.answerSeq) return
    } else if (result.baseVersion) return
    return result
  } catch { return }
}
