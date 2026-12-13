import { decodeRoleReference, desktopFeature, roleSource, type InputOccurrence, type RoleComposer, type RoleReference } from './role-draft.js'
import type { DesktopTaskClient } from './role-catalog-control.js'

interface Attempt {
  readonly signal: AbortSignal
  readonly occurrences: readonly InputOccurrence[]
}

interface NativeComposer extends RoleComposer {
  readonly core: { readonly sendingAttempt?: Attempt; beginAttempt(...args: unknown[]): Attempt }
  setDraft(...args: unknown[]): void
  applySinkOutcome(attempt: Attempt, outcome: { kind: string }): void
  commitDraft(retainSuffixOf: string | null): void
}

interface NativePart { readonly type: string; readonly text?: string }
export interface NativeRoleSession {
  readonly sessionId: string
  getSnapshot(): { readonly subagent: unknown }
  prompt(parts: NativePart[], mode: 'queue' | 'steer', signal?: AbortSignal, requestId?: string): Promise<unknown>
  retireFailedSubmission(requestId: string): void
}

interface NativeBinding { composer: RoleComposer; session: NativeRoleSession }
interface RoleSend {
  readonly reference: RoleReference
  readonly ref: string
  readonly epoch: string | false | undefined
  ready: boolean
  dispatching: boolean
}
interface Send {
  readonly attempt: Attempt
  readonly draftRevision: number
  readonly draftInstance: number
  readonly attachments: readonly unknown[]
  role?: RoleSend
}

const adapterKey = Symbol.for('dshos-link.native-role-shell')

function replace<T extends object, K extends keyof T>(owner: T, key: K, extension: T[K]): () => void {
  const original = Object.getOwnPropertyDescriptor(owner, key)
  Object.defineProperty(owner, key, { configurable: true, writable: true, value: extension })
  return () => {
    if (owner[key] !== extension) return
    if (original) Object.defineProperty(owner, key, original)
    else Reflect.deleteProperty(owner, key)
  }
}

async function textHash(parts: NativePart[]): Promise<string> {
  const text = parts.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
  if (!text.trim()) throw Error('角色发送缺少正文。')
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Capture the native attempt before asynchronous command or reference
 * resolution. Only that attempt's successful editor commit is conditional. */
class NativeComposerSend {
  private readonly restore: (() => void)[] = []
  private readonly sends = new WeakMap<AbortSignal, Send>()
  private draftInstance = 0
  private settling?: Send
  private disposed = false
  readonly supportsRole: boolean

  constructor(private readonly composer: NativeComposer, private readonly session: NativeRoleSession,
    private readonly roleRemote: () => DesktopTaskClient | undefined, private readonly isCurrent: () => boolean,
    private readonly roleEpoch: () => string | false | undefined) {
    const { core, setDraft, applySinkOutcome, commitDraft } = composer
    const { prompt, retireFailedSubmission } = session
    this.supportsRole = typeof prompt === 'function' && typeof retireFailedSubmission === 'function'
    if (Reflect.has(composer, adapterKey) || !core ||
      [core.beginAttempt, setDraft, applySinkOutcome, commitDraft]
      .some(method => typeof method !== 'function')) throw Error('draft_native_contract_unavailable')
    const { beginAttempt } = core
    try {
      Object.defineProperty(composer, adapterKey, { configurable: true, value: this })
      this.restore.push(() => { if (Reflect.get(composer, adapterKey) === this) Reflect.deleteProperty(composer, adapterKey) })
      this.restore.push(replace(composer, 'setDraft', (...args) => {
        this.draftInstance++
        return setDraft.apply(composer, args)
      }))
      this.restore.push(replace(core, 'beginAttempt', (...args) => {
        const attempt = beginAttempt.apply(core, args)
        if (!this.disposed) {
          const { draftRev, attachmentIds } = composer.state.getSnapshot()
          const send: Send = { attempt, draftRevision: draftRev, draftInstance: this.draftInstance, attachments: attachmentIds }
          const roles = attempt.occurrences.filter(item => item.source === roleSource)
          if (roles.length === 1) {
            const ref = roles[0]!.ref
            try {
              send.role = { reference: decodeRoleReference(ref), ref, epoch: this.roleEpoch(), ready: false, dispatching: false }
            } catch { /* The codec will surface an invalid role reference. */ }
          }
          this.sends.set(attempt.signal, send)
        }
        return attempt
      }))
      this.restore.push(replace(composer, 'commitDraft', boundary => {
        if (!this.settling || this.sameDraft(this.settling)) commitDraft.call(composer, boundary)
      }))
      this.restore.push(replace(composer, 'applySinkOutcome', (attempt, outcome) => {
        const send = this.sends.get(attempt.signal)
        if (send?.attempt !== attempt) return applySinkOutcome.call(composer, attempt, outcome)
        if (composer.core.sendingAttempt !== attempt) return
        const previous = this.settling
        this.settling = outcome.kind === 'success' ? send : undefined
        try { return applySinkOutcome.call(composer, attempt, outcome) }
        finally { this.settling = previous }
      }))
      if (this.supportsRole) this.restore.push(replace(session, 'prompt', (parts, mode, signal, requestId) => {
        const send = signal && this.sends.get(signal)
        const role = send?.role
        if (!role || !send) return prompt.call(session, parts, mode, signal, requestId)
        return (async () => {
          try {
            const remote = this.roleRemote()
            if (!remote || !requestId || !role.ready || role.dispatching || !this.roleCurrent(role) ||
              composer.core.sendingAttempt !== send.attempt || signal?.aborted) throw Error('角色发送未能核对原请求。')
            role.dispatching = true
            const textDigest = await textHash(parts)
            const bound = await desktopFeature(remote, 'roles.bind', role.reference, {
              operationId: role.reference.operationId, requestId, textDigest,
            })
            if (bound.status === 'role-changed') throw Error('角色已更新，请保留原稿并重新选择专家。')
            if (bound.status !== 'bound' || bound.operationId !== role.reference.operationId ||
              bound.sessionId !== role.reference.sessionId || bound.requestId !== requestId ||
              this.roleRemote() !== remote || !this.roleCurrent(role) || composer.core.sendingAttempt !== send.attempt || signal?.aborted) {
              throw Error('角色发送结果待核实，请按原号查回。')
            }
          } catch (error) {
            if (requestId) retireFailedSubmission.call(session, requestId)
            throw error
          }
          return prompt.call(session, parts, mode, signal, requestId)
        })()
      }))
    } catch (error) {
      this.uninstall()
      throw error
    }
  }

  private sameDraft(send: Send): boolean {
    const snapshot = this.composer.state.getSnapshot()
    return snapshot.draftRev === send.draftRevision && this.draftInstance === send.draftInstance &&
      snapshot.attachmentIds === send.attachments
  }

  private roleCurrent(role: RoleSend): boolean {
    return !!role.epoch && this.roleEpoch() === role.epoch && !this.disposed && this.isCurrent() && this.session.getSnapshot().subagent === null
  }

  async serialize(ref: string, signal: AbortSignal): Promise<string> {
    const send = this.sends.get(signal)
    const role = send?.role
    const remote = this.roleRemote()
    const current = () => {
      signal.throwIfAborted()
      if (!remote || this.roleRemote() !== remote || !send || role?.ref !== ref ||
        this.composer.core.sendingAttempt !== send.attempt || !this.roleCurrent(role) || !this.sameDraft(send)) {
        throw Error('角色草稿已变化，请核对后手动发送。')
      }
    }
    current()
    const reference = role!.reference
    const prepared = await desktopFeature(remote!, 'roles.serialize', reference, { operationId: reference.operationId })
    current()
    if (prepared.status === 'role-changed') throw Error('角色已更新，请保留原稿并重新选择专家。')
    if (prepared.status !== 'prepared' || prepared.operationId !== reference.operationId || prepared.sessionId !== reference.sessionId ||
      prepared.roleId !== reference.roleId || prepared.roleVersion !== reference.roleVersion || typeof prepared.instruction !== 'string') {
      throw Error('角色发送暂不可用，请按原号查回。')
    }
    role!.ready = true
    return prepared.instruction
  }

  dispose(): void {
    this.disposed = true
    const active = this.composer.core.sendingAttempt
    if (!active || this.sends.get(active.signal)?.attempt !== active) return this.uninstall()
    // An already dispatched native receipt can still arrive during plugin reload.
    const stop = this.composer.state.subscribe(() => {
      if (this.composer.core.sendingAttempt === active) return
      stop()
      this.uninstall()
    })
  }

  private uninstall(): void {
    for (const restore of this.restore.splice(0).reverse()) restore()
  }
}

export class ComposerSendBridge {
  private readonly installed = new WeakMap<RoleComposer, NativeComposerSend>()
  private readonly shells = new Set<WeakRef<NativeComposerSend>>()

  constructor(private readonly roleRemote: () => DesktopTaskClient | undefined,
    private readonly bindingFor: (sessionId: string) => NativeBinding | undefined,
    private readonly roleEpoch: () => string | false | undefined) {}

  protect(sessionId: string): void {
    const binding = this.bindingFor(sessionId)
    if (binding?.session.sessionId === sessionId) this.ensure(binding, sessionId)
  }

  composerFor(sessionId: string): RoleComposer | undefined {
    const binding = this.bindingFor(sessionId)
    if (!binding || binding.session.sessionId !== sessionId || binding.session.getSnapshot().subagent !== null) return
    if (this.ensure(binding, sessionId)?.supportsRole) return binding.composer
  }

  private ensure(binding: NativeBinding, sessionId: string): NativeComposerSend | undefined {
    const { composer, session } = binding
    const installed = this.installed.get(composer)
    if (installed) return installed
    try {
      const guard = new NativeComposerSend(composer as NativeComposer, session, this.roleRemote, () => {
        const current = this.bindingFor(sessionId)
        return current?.composer === composer && current.session === session
      }, this.roleEpoch)
      this.installed.set(composer, guard)
      for (const handle of this.shells) if (!handle.deref()) this.shells.delete(handle)
      this.shells.add(new WeakRef(guard))
      return guard
    } catch { return }
  }

  async serialize(ref: string, signal: AbortSignal): Promise<string> {
    const { sessionId } = decodeRoleReference(ref)
    const composer = this.bindingFor(sessionId)?.composer
    const guard = composer && this.installed.get(composer)
    if (!guard) throw Error('专业角色输入扩展暂不可用，请保留原稿。')
    return guard.serialize(ref, signal)
  }

  dispose(): void {
    for (const handle of this.shells) handle.deref()?.dispose()
    this.shells.clear()
  }
}
