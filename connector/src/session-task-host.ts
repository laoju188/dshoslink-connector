import { taskDigest, type AcceptedTask, type SessionTaskIntent, type TaskStart } from './session-task-receipts.js'
import type { TaskState } from './session-task-contract.js'
import { matchesParentTaskMessage, type ParentTaskEvidence } from './session-task-parent.js'

interface SessionRef {
  readonly id: string
  readonly header: { readonly createdAt: number }
}
interface AgentRef { readonly id: string; readonly session: SessionRef }
interface ParentAgent extends AgentRef {
  readonly inbox: { readonly hasPending: boolean }
  runMaintenance<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T>
}
interface Activation { readonly childId: string; readonly messageId: string; readonly result: Promise<unknown> }
type LogReader = (sessionId: string) => Promise<unknown>

interface TaskHost {
  readonly agents: { get(id: string): AgentRef | undefined }
  on(event: 'agent/pre-step', handler: (request: { agent: AgentRef; signal: AbortSignal },
    next: () => Promise<unknown>) => Promise<unknown>): () => void
  readonly sessions: { flush(session: SessionRef): Promise<boolean> }
  readonly sessionQuery: { readSession: LogReader }
  readonly subagents: { startActivation(spec: {
    parent: AgentRef; childId: string; provider: string; label: string; maxDepth: number
    signal: AbortSignal; delivery: 'caller'; prompt: Array<{ type: 'text'; text: string }>
  }): Promise<Activation> }
}

interface Purpose {
  readonly parent: ParentAgent
  readonly provider: string
  readonly label: string
  readonly text: string
  readonly signal: AbortSignal
  // Only the initial decision depends on an empty queue and no pending approval.
  readonly canAdmit: () => boolean
  // Identity, binding, immutable target version and model must remain current.
  readonly contextIsCurrent: () => boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function ownEvents(snapshot: Record<string, unknown>): Record<string, unknown>[] {
  const inherited = snapshot.inheritedEventCount
  if (!Number.isSafeInteger(inherited) || Number(inherited) < 0 || !Array.isArray(snapshot.events)) return []
  return snapshot.events.filter(event => record(event) && Number.isSafeInteger(event.seq) && event.seq >= Number(inherited))
}

// Verify the exact parent catalog, child incarnation and original inbox
// message while the live guard still controls the model handoff.
export async function readHostTaskAcceptance(read: LogReader, intent: SessionTaskIntent,
  parentCreatedAt: number): Promise<string | undefined> {
  const { messageId } = await readTaskEvidence(read, intent, parentCreatedAt)
  return messageId
}

async function readTaskEvidence(read: LogReader, intent: SessionTaskIntent, parentCreatedAt: number) {
  const [parentValue, childValue] = await Promise.all([read(intent.parentSessionId), read(intent.childId)])
  const parent = record(parentValue), child = record(childValue)
  if (!parent || !child) return {}
  const parentHeader = record(parent.session), childHeader = record(child.session)
  if (parentHeader?.id !== intent.parentSessionId || parentHeader.createdAt !== parentCreatedAt || childHeader?.id !== intent.childId
    || childHeader.parentSession !== intent.parentSessionId || childHeader.origin !== 'subagent'
    || !Number.isSafeInteger(childHeader.createdAt)) return {}
  const link = ownEvents(parent).some(event => event.type === 'subagent/catalog'
    && record(event.data)?.childId === intent.childId && record(event.data)?.childCreatedAt === childHeader.createdAt)
  if (!link) return {}
  const events = ownEvents(child)
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    const inserted = record(event.data)?.inserted
    if (!Array.isArray(inserted) || inserted.length === 0) continue
    if (inserted.length !== 1) return {}
    const message = record(inserted[0])
    if (typeof message?.id !== 'string' || message.role !== 'user' || record(message.source)?.kind !== 'user'
      || !Array.isArray(message.content) || message.content.length !== 1) return {}
    const block = record(message.content[0])
    if (block?.type === 'text' && typeof block.text === 'string' && taskDigest(block.text) === intent.promptDigest) {
      return { messageId: message.id, events, promptSeq: Number(event.seq), childCreatedAt: Number(childHeader.createdAt),
        eventCount: (child.events as unknown[]).length }
    }
    return {}
  }
  return {}
}

export interface InspectableAgent extends AgentRef {
  readonly status: string
  readonly session: SessionRef & { readonly seq: number }
  readonly inbox?: {
    readonly nextStep: readonly unknown[]
    readonly nextTurn?: readonly unknown[]
    remove?(messageId: string): boolean
  }
  cancel?(cause: { kind: 'user' }, options: { keepInbox: true }): void
}

export interface TaskInspectionHost {
  readonly agents?: {
    get(id: string): InspectableAgent | undefined
    turnBoundaryOf?(session: InspectableAgent['session']): { readonly openTurnStartSeq: number | null; readonly lastTurn: number }
  }
  readonly subagents?: { interrupt(id: string, authority: { kind: 'ancestor'; agent: InspectableAgent }): void }
  readonly sessionQuery: { readSession: LogReader }
  readonly readParent?: (intent: SessionTaskIntent, parentCreatedAt: number) => Promise<ParentTaskEvidence | undefined>
  readonly attachParent?: (id: string) => Promise<InspectableAgent | undefined>
  readonly watchParentInsertion?: (parent: InspectableAgent, inserted: (message: unknown) => void) => () => void
}

const unknown = { state: 'unknown' } as const

async function inspectParentTask(host: TaskInspectionHost, task: AcceptedTask, current: () => boolean, stop: boolean,
  parent: InspectableAgent | undefined): Promise<TaskState> {
  const read = () => host.readParent?.(task, task.parentCreatedAt)
  const sameParent = (agent: InspectableAgent) => host.agents?.get(task.parentSessionId) === agent &&
    agent.session.id === task.parentSessionId && agent.session.header.createdAt === task.parentCreatedAt
  const stopped = (evidence: ParentTaskEvidence) => {
    const agent = host.agents?.get(task.parentSessionId)
    return current() && evidence.messageId === task.messageId && evidence.queue === 'withdrawn' &&
      (!agent || (sameParent(agent) && agent.session.seq === evidence.eventCount))
  }
  let evidence = await read()
  if (!current() || evidence?.messageId !== task.messageId) return unknown
  if (evidence.queue === 'pending' && stop) {
    if (!parent) {
      // Use the same official idle attach used by queue actions after restart.
      parent = await host.attachParent?.(task.parentSessionId)
      if (!current() || !parent || !sameParent(parent)) return unknown
      evidence = await read()
    } else if (sameParent(parent) && parent.session.seq !== evidence.eventCount) {
      // One fresh observation is safe before attempting any queue mutation.
      evidence = await read()
    }
    if (!current() || evidence?.messageId !== task.messageId) return unknown
    if (evidence.queue === 'pending') {
      const inbox = parent.inbox
      if (!sameParent(parent) || parent.session.seq !== evidence.eventCount || typeof inbox?.remove !== 'function' ||
        !Array.isArray(inbox.nextTurn) || !inbox.nextTurn.some(item => matchesParentTaskMessage(item, task, task.messageId)) ||
        !current()) return unknown
      // The official remove checks exactly one id and never wakes the driver.
      // The guard and mutation are synchronous, like the active-turn guard.
      if (!inbox.remove(task.messageId)) return unknown
      const durable = await read()
      return durable && stopped(durable) ? { state: 'stopped' } : unknown
    }
  }
  if (evidence.queue === 'withdrawn') return stopped(evidence) ? { state: 'stopped' } : unknown
  if (!evidence.turn) return unknown
  const { state, isolated, claim } = evidence.turn
  if (state !== 'running') return { state }
  // An active stop still requires the exact live turn and log tail.
  if (!parent || !sameParent(parent) || parent.status !== 'running' || parent.session.seq !== evidence.eventCount) return unknown
  if (claim) {
    const boundary = host.agents?.turnBoundaryOf?.(parent.session)
    if (boundary?.openTurnStartSeq !== claim.startSeq || boundary.lastTurn !== claim.turn) return unknown
  }
  if (stop) {
    const steering = parent.inbox?.nextStep
    if (!isolated || !Array.isArray(steering) || steering.length || typeof parent.cancel !== 'function' || !current()) return unknown
    // alpha.3 returns an unopened claim to the front of the inbox on abort.
    // Its synchronous insertion notification happens before the loop can wake again.
    const stopWatching = claim && host.watchParentInsertion?.(parent, message => {
      if (!matchesParentTaskMessage(message, task, task.messageId)) return
      stopWatching?.()
      const boundary = host.agents?.turnBoundaryOf?.(parent.session)
      if (!current() || !sameParent(parent) || boundary?.openTurnStartSeq !== claim.startSeq ||
        boundary.lastTurn !== claim.turn) return
      const inbox = parent.inbox
      if (inbox?.nextTurn?.some(item => matchesParentTaskMessage(item, task, task.messageId))) inbox.remove?.(task.messageId)
    })
    try { parent.cancel({ kind: 'user' }, { keepInbox: true }) }
    catch (error) { stopWatching?.(); throw error }
  }
  return { state }
}

/** Observe only the original turn. Another continuation on the same child is
 * neither this operation's result nor an authorized stop target. */
export async function inspectHostTask(host: TaskInspectionHost, task: AcceptedTask, current: () => boolean,
  stop = false): Promise<TaskState> {
  if (!current()) return unknown
  const parent = host.agents?.get(task.parentSessionId)
  if (task.execution === 'parent') {
    try { return await inspectParentTask(host, task, current, stop, parent) } catch { return unknown }
  }
  const child = host.agents?.get(task.childId)
  try {
    const evidence = await readTaskEvidence(id => host.sessionQuery.readSession(id), task, task.parentCreatedAt)
    if (!current() || evidence.messageId !== task.messageId || !evidence.events) return unknown
    const events = evidence.events
    const start = events.find(event => event.type === 'turn/start')
    const turn = record(start?.data)?.turn
    if (!start || Number(start.seq) <= evidence.promptSeq || !Number.isSafeInteger(turn)) return unknown
    const end = events.find(event => event.type === 'turn/end' && Number(event.seq) > Number(start.seq)
      && record(event.data)?.turn === turn)
    if (end) {
      switch (record(record(end.data)?.reason)?.kind) {
        case 'completed': return { state: 'completed' }
        case 'aborted': return { state: 'stopped' }
        case 'max-tokens': case 'error': case 'blocked': return { state: 'failed' }
        default: return unknown
      }
    }
    if (!child || host.agents?.get(task.childId) !== child || child.status !== 'running'
      || child.session.id !== task.childId || child.session.header.createdAt !== evidence.childCreatedAt
      || child.session.seq !== evidence.eventCount) return unknown
    if (stop) {
      if (!host.subagents || !parent || host.agents.get(task.parentSessionId) !== parent
        || parent.session.id !== task.parentSessionId || parent.session.header.createdAt !== task.parentCreatedAt
        || events.filter(event => event.type === 'turn/start').length !== 1
        || events.some(event => event.type === 'agent/inbox/spliced'
          && Array.isArray(record(event.data)?.inserted) && (record(event.data)!.inserted as unknown[]).some(
            message => record(message)?.id !== task.messageId))) return unknown
      // The official runtime verifies exact live ancestry again. A delivered
      // interrupt may still be settling, so only the original turn/end proves stopped.
      host.subagents.interrupt(task.childId, { kind: 'ancestor', agent: parent })
    }
    return { state: 'running' }
  } catch { return unknown }
}

/** Decide admission while the official parent driver owns maintenance. Later
 * ordinary sends can enter its native queue and wake it on release. The child
 * never waits for a parent approval to provide the durable acceptance proof. */
export function startWithDurableReceipt(ctx: TaskHost, purpose: Purpose): TaskStart {
  return async (intent, confirm, authorized, hold, witness) => {
    const current = () => !purpose.signal.aborted && authorized() && purpose.contextIsCurrent()
      && ctx.agents.get(intent.parentSessionId) === purpose.parent
    if (purpose.parent.id !== intent.parentSessionId || purpose.parent.session.id !== intent.parentSessionId
      || taskDigest(purpose.text) !== intent.promptDigest || !current()) return 'not-accepted'
    let entered = false
    try {
      return await purpose.parent.runMaintenance(async (maintenanceSignal): Promise<void | 'not-accepted'> => {
        entered = true
        if (!current() || maintenanceSignal.aborted || purpose.parent.inbox.hasPending || !purpose.canAdmit()) return 'not-accepted'
        const parentCreatedAt = purpose.parent.session.header.createdAt
        const signal = AbortSignal.any([maintenanceSignal, purpose.signal])
        let settle!: (admitted: boolean) => void
        const decision = new Promise<boolean>(resolve => { settle = resolve })
        const remove = ctx.on('agent/pre-step', async ({ agent, signal: stepSignal }, next) => {
          if (agent.id !== intent.childId) return next()
          if (!await decision || agent.session.id !== intent.childId || stepSignal.aborted || !current()) {
            throw Error('task_receipt_not_executable')
          }
          return next()
        })
        let live: Activation | undefined
        try {
          live = await ctx.subagents.startActivation({
            parent: purpose.parent, childId: intent.childId, provider: purpose.provider, label: purpose.label,
            maxDepth: 1, signal, delivery: 'caller', prompt: [{ type: 'text', text: purpose.text }],
          })
          // Keep the guard until the host has finished the child, even if the
          // submitting caller disappears or the child's first step is delayed.
          void live.result.then(remove, remove)
          const child = ctx.agents.get(intent.childId)
          if (!child || live.childId !== intent.childId || child.session.id !== intent.childId
            || !await ctx.sessions.flush(child.session) || !await ctx.sessions.flush(purpose.parent.session)) {
            throw Error('task_receipt_flush')
          }
          const messageId = await readHostTaskAcceptance(id => ctx.sessionQuery.readSession(id), intent, parentCreatedAt)
          if (messageId === undefined || messageId !== live.messageId || signal.aborted || !current()) {
            hold()
            throw Error('task_receipt_unconfirmed')
          }
          // Store only plugin metadata. Older hosts can read the native session
          // unchanged, even if this connector is removed during rollback.
          witness(parentCreatedAt, messageId)
          confirm(messageId)
          settle(true)
        } finally {
          settle(false)
          if (!live) remove()
        }
      })
    } catch (error) {
      // The official driver refuses an occupied parent before invoking work.
      if (!entered) return 'not-accepted'
      throw error
    }
  }
}
