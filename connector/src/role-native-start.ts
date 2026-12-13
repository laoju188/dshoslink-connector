import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { hostServiceIdentity, type ArtifactSessionLease } from './artifact-session-authority.js'
import { waitForRecommendation } from './recommendation-flow.js'
import type { TaskStart } from './session-task-receipts.js'

type Model = { provider: string; model: string; reasoningEffort?: string }
interface Actor {
  readonly status: string
  readonly phase: { kind: string; lastTurn?: number }
  readonly session: { readonly id: string; readonly header: { readonly createdAt: number }; readonly seq: number }
  readonly inbox: { readonly hasPending: boolean }
  readonly model: { current(): Model | undefined }
  wakeDriver(): void
  whenIdle(): Promise<void>
}

interface RoleMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly [{ type: 'text'; text: string }]
  readonly source: { kind: 'dshos-link-task'; delivery: 'step'; taskId: string; operationId: string; taskKind: 'role' }
}
type CandidateMessage = { readonly id: string; readonly source: { kind: string } }
type Step = { agent: Actor; turn: number; step: number; signal: AbortSignal; modelSelection: Model;
  messages: readonly CandidateMessage[] }
type Decision = { kind: 'reject' } | { kind: 'enter'; messages: readonly CandidateMessage[] }
interface RoleHooks {
  on(event: 'agent/pre-step', callback: (step: Step, next: () => Promise<Decision>) => Promise<Decision>): () => void
  on(event: 'agent/request', callback: (step: Omit<Step, 'messages' | 'modelSelection'>,
    next: () => Promise<Model>) => Promise<Model>): () => void
  on(event: 'session/event', callback: (session: Actor['session'], event: { type: string; data?: { id?: string } }) => void): () => void
}
interface Start {
  readonly actor: Actor
  readonly turn: number
  readonly seq: number
  readonly model: Model
  readonly message: RoleMessage
  readonly current: () => boolean
  readonly enabled: () => boolean
  readonly offer: () => void
  entered: boolean
}

const sameModel = (left: Model | undefined, right: Model) =>
  left?.provider === right.provider && left.model === right.model && left.reasoningEffort === right.reasoningEffort

/** The rc.5 and alpha.3 loop driver can open an empty turn. Only our live,
 * approved first-step hook supplies the role message. It never enters the
 * native inbox, including during an interrupted start. */
export class NativeRoleStart {
  private readonly starting = new Map<string, Start>()
  private removeHooks?: () => void

  constructor(private readonly ctx: Context) {}

  private install(): () => void {
    const hooks = this.ctx as unknown as RoleHooks
    const step = hooks.on('agent/pre-step', async (payload, next) => {
      const start = this.starting.get(payload.agent.session.id)
      if (!start || payload.step !== 1 || payload.turn !== start.turn ||
        hostServiceIdentity(payload.agent) !== hostServiceIdentity(start.actor)) return next()
      const decision = await next()
      if (decision.kind !== 'enter' || start.entered || payload.messages.length !== 0 ||
        decision.messages.some(message => message.source.kind !== 'runtime-context')) return decision
      if (payload.signal.aborted || !start.current() || !start.enabled() || !sameModel(payload.modelSelection, start.model) ||
        payload.agent.inbox.hasPending) return { kind: 'reject' }
      start.offer()
      start.entered = true
      return { ...decision, messages: [start.message, ...decision.messages] }
    })
    const request = hooks.on('agent/request', async (payload, next) => {
      const start = this.starting.get(payload.agent.session.id)
      if (!start?.entered || payload.step !== 1 || payload.turn !== start.turn ||
        hostServiceIdentity(payload.agent) !== hostServiceIdentity(start.actor)) return next()
      const config = await next()
      if (payload.signal.aborted || !start.current() || !sameModel(config, start.model)) {
        throw Error('role_native_admission_changed')
      }
      return config
    })
    return () => { request(); step() }
  }

  close(): void {
    this.starting.clear()
    this.removeHooks?.()
    this.removeHooks = undefined
  }

  private find(lease: ArtifactSessionLease): Actor | undefined {
    const actors = this.ctx.get('agents') as { get(id: string): Actor | undefined } | undefined
    const actor = actors?.get(lease.sessionId)
    if (actor?.session.id === lease.sessionId && actor.session.header.createdAt === lease.sessionCreatedAt) return actor
  }

  selection(lease: ArtifactSessionLease): Model | undefined {
    const actor = this.find(lease)
    const model = actor?.model.current()
    const actors = this.ctx.get('agents') as { turnBoundaryOf?: unknown } | undefined
    if (lease.asOfSeq < 0 || !actor || actor.status !== 'idle' || actor.phase?.kind !== 'idle' ||
      !Number.isSafeInteger(actor.phase.lastTurn) || actor.inbox.hasPending !== false ||
      typeof actors?.turnBoundaryOf !== 'function' ||
      typeof actor.wakeDriver !== 'function' || typeof actor.whenIdle !== 'function' ||
      this.starting.has(lease.sessionId) || !model?.provider || !model.model) return
    return { ...model }
  }

  inactive(sessionId: string): boolean {
    const actors = this.ctx.get('agents') as { get(id: string): Actor | undefined } | undefined
    const actor = actors?.get(sessionId)
    return typeof actors?.get === 'function' && !this.starting.has(sessionId) &&
      (!actor || actor.status === 'idle' && actor.phase?.kind === 'idle' && actor.inbox.hasPending === false)
  }

  bind(lease: ArtifactSessionLease, model: Model, text: string, signal: AbortSignal, enabled: () => boolean): TaskStart {
    return async (intent, _confirm, authorized, _hold, witness, offer) => {
      if (!authorized() || !enabled() || signal.aborted || !sameModel(this.selection(lease), model)) return 'not-accepted'
      const actor = this.find(lease)
      const lastTurn = actor?.phase.lastTurn
      if (!actor || lastTurn === undefined) return 'not-accepted'
      const owner = hostServiceIdentity(actor)
      const current = () => {
        try {
          lease.assertCurrent()
          return !signal.aborted && hostServiceIdentity(this.find(lease)) === owner && sameModel(actor.model.current(), model)
        } catch { return false }
      }
      if (!current()) return 'not-accepted'
      const message: RoleMessage = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
        source: { kind: 'dshos-link-task', delivery: 'step', taskId: intent.childId, operationId: intent.operationId, taskKind: 'role' } }
      const start: Start = { actor, turn: lastTurn + 1, seq: actor.session.seq, model, message, current, enabled, offer, entered: false }
      let markAppended!: () => void
      const appended = new Promise<void>(resolve => { markAppended = resolve })
      const hooks = this.ctx as unknown as RoleHooks
      const off = hooks.on('session/event', (session, event) => {
        if (hostServiceIdentity(session) === hostServiceIdentity(actor.session) && event.type === 'user/message' &&
          event.data?.id === message.id) markAppended()
      })
      try {
        witness(lease.sessionCreatedAt, message.id)
        if (!current() || !authorized() || !enabled() || actor.phase.kind !== 'idle' || actor.session.seq !== start.seq ||
          actor.inbox.hasPending || this.starting.has(lease.sessionId)) return 'not-accepted'
        this.removeHooks ??= this.install()
        this.starting.set(lease.sessionId, start)
        actor.wakeDriver()
        const opened = await waitForRecommendation(Promise.race([
          appended.then(() => true),
          actor.whenIdle().then(() => false),
        ]), signal)
        // If the hook supplied the message but admission is indeterminate,
        // the original id stays unknown until it is found in the durable log.
        if (!opened && !start.entered) return 'not-accepted'
      } finally {
        off()
        if (this.starting.get(lease.sessionId) === start) this.starting.delete(lease.sessionId)
        if (this.starting.size === 0) this.close()
      }
    }
  }
}
