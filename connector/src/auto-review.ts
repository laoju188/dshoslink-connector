import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { RecommendationRemoteResult } from './recommendation-settings-remote.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'plugin-manager/changed'(change: { reason: string }): void
  }
}

const namespace = 'dshosAutoReview'
const official = '@deepseek-ai/dsh-experimental-auto-review'
export interface LiveAutoSession {
  header: { id: string }
  requestHeader?(): { config: { provider: string; model: string } } | undefined
  snapshotEvents(): readonly { type: string; seq: number }[]
}
interface Agent {
  session: LiveAutoSession; status: string; inbox: { nextTurn: readonly unknown[]; nextStep: readonly unknown[] }
  model: { current(): { provider: string; model: string } }
  cancel(reason: { kind: 'hook'; reason: string }, options: { keepInbox: boolean }): void
}
interface Reviewer {
  inject: string[]
  start(ctx: Context, state: {
    selection(session: LiveAutoSession): (() => boolean) | undefined
    revoke(session: LiveAutoSession): void
  }): () => Promise<void>
}
interface SessionState {
  owns: boolean; ready: boolean; revision: string
  activation?: string
  enter?: (trusted: () => boolean, until: AbortSignal) => boolean
  leave?: () => boolean
}
interface Invocation {
  peer?: { principal?: { kind?: string }; signal?: AbortSignal }
  signal?: AbortSignal
}
interface Grant {
  readonly activation: string
  readonly stillAuthorized: () => boolean
  readonly permissionRevision: string
  readonly until: AbortSignal
  readonly remove: () => void
}

class AutoReviewRemote extends Service {
  readonly typertRemote = Object.freeze({ service: this, serviceKey: namespace, namespace })
  constructor(ctx: Context, private readonly handle: (body: string, current: () => boolean) => Promise<RecommendationRemoteResult>,
    readonly state: (session: LiveAutoSession) => SessionState) {
    super(ctx, namespace)
  }

  async request(body: string): Promise<RecommendationRemoteResult> {
    const call = (this.ctx as Context & { invocation?: Invocation }).invocation
    const current = () => call?.peer?.principal?.kind === 'owner' && !call.peer.signal?.aborted && !call.signal?.aborted
    if (!current()) return { status: 401, body: '' }
    const response = await this.handle(body, current)
    return current() ? response : { status: 401, body: '' }
  }
}

export function registerAutoReview(ctx: Context): void {
  ctx.inject(['permissionPresets'], async scope => {
    let reviewer: Reviewer
    try { reviewer = await import(new URL('./guarded-auto.js', import.meta.url).href) }
    catch { scope.logger.warn('Link Auto unavailable on this desktop host'); return }
    scope.inject([...reviewer.inject, 'pluginManager'], local => {
      const manager = local.get('pluginManager') as { listPlugins(): Promise<{ moduleName: string; enabled: boolean }[]> }
      const presets = local.get('permissionPresets') as { names: readonly string[]; current(s: LiveAutoSession): string }
      const sandbox = local.get('sandboxPolicy') as { resolve(input: { session: LiveAutoSession }): { mode: string } }
      const approval = local.get('approval') as { effectivePolicy(s: LiveAutoSession): string }
      const agents = local.get('agents') as { get(id: string): Agent | undefined }
      const workspace = () => local.get('workspaceRegistry') as { list(): readonly { id: string; sessionIds: readonly string[] }[] } | undefined
      const grants = new Map<LiveAutoSession, Grant>()
      let stop: (() => Promise<void>) | undefined
      let revision = randomUUID()
      // A session entering or leaving must not invalidate an open settings page.
      let switchRevision = revision
      function changeSwitch() { switchRevision = revision = randomUUID() }
      let closing = false
      let cleanupFailed = false
      let disposed = false
      let conflict: boolean | undefined
      let inventory = 0

      const restricted = (session: LiveAutoSession) => {
        const preset = presets.current(session)
        return (preset === 'workspace-write' || preset === 'read-only') && sandbox.resolve({ session }).mode === preset &&
          approval.effectivePolicy(session) === 'ask'
      }
      function permissionRevision(session: LiveAutoSession) {
        const model = agents.get(session.header.id)?.model.current()
        const rows = workspace()?.list().filter(item => item.sessionIds.includes(session.header.id))
        if (!model?.provider || !model.model || rows?.length !== 1 || !rows[0]?.id || !restricted(session)) return
        const newest = new Map<string, number>()
        for (const event of session.snapshotEvents()) {
          if (/^(?:sandbox\/mode|approval\/policy|permission\/preset|model\/selection)$/u.test(event.type)) newest.set(event.type, event.seq)
        }
        return JSON.stringify([rows[0].id, model.provider, model.model, [...newest]])
      }
      function revoke(session: LiveAutoSession) {
        const grant = grants.get(session)
        if (!grant) return
        grants.delete(session)
        grant.remove()
        revision = randomUUID()
        const agent = agents.get(session.header.id)
        if (agent?.session === session && agent.status === 'running') {
          agent.cancel({ kind: 'hook', reason: 'Link Auto authorization ended' }, { keepInbox: true })
        }
      }
      function current(session: LiveAutoSession, grant: Grant) {
        try {
          return grants.get(session) === grant && !!stop && !disposed && !closing && !cleanupFailed && conflict === false &&
            !presets.names.includes('auto') && agents.get(session.header.id)?.session === session &&
            !grant.until.aborted && grant.stillAuthorized() && grant.permissionRevision === permissionRevision(session)
        } catch { return false }
      }
      function selection(session: LiveAutoSession) {
        const grant = grants.get(session)
        if (grant) return () => current(session, grant)
      }
      function sweep() {
        for (const [session, grant] of grants) if (!current(session, grant)) revoke(session)
      }
      const tick = setInterval(sweep, 250)
      tick.unref()
      local.on('session/event', session => {
        const actual = agents.get(session.id)?.session
        if (actual && grants.has(actual)) sweep()
      })
      // Closing and revocation are synchronous with the published boundary;
      // cancellation leaves the original inbox and receipts in the host.
      async function disable() {
        if (closing || !stop) return
        changeSwitch()
        closing = true
        for (const session of grants.keys()) revoke(session)
        try {
          await stop()
          stop = undefined
        } catch (error) {
          cleanupFailed = true
          local.logger.error(error)
        }
        finally { closing = false }
      }
      async function checkProviders() {
        const check = ++inventory
        let overlap: boolean | undefined
        try {
          const plugins = await manager.listPlugins()
          overlap = presets.names.includes('auto') || plugins.some(row => row.moduleName === official && row.enabled)
        } catch { local.logger.warn('Link Auto could not verify the plugin inventory') }
        if (disposed || check !== inventory) return false
        if (conflict !== overlap) changeSwitch()
        conflict = overlap
        if (conflict !== false) await disable()
        return !disposed && check === inventory
      }
      local.on('plugin-manager/changed', () => {
        conflict = undefined
        changeSwitch()
        for (const session of grants.keys()) revoke(session)
        void checkProviders()
      })
      const onCatalogChanged = local.on as (event: string, listener: () => void) => unknown
      onCatalogChanged('permission-presets/catalog-changed', () => {
        if (!presets.names.includes('auto')) return
        conflict = true
        void disable()
      })
      local.on('internal/plugin', fiber => {
        if (fiber.uid !== null || (fiber !== ctx.fiber && fiber !== scope.fiber && fiber !== local.fiber)) return
        disposed = true
        void disable()
      }, { prepend: true })

      function reply(status: number) {
        const mode = closing ? 'closing' : disposed || cleanupFailed || conflict === undefined ? 'unavailable' :
          conflict ? 'conflict' : stop ? 'active' : 'off'
        return { status, body: JSON.stringify({ mode, revision: switchRevision }) }
      }
      new AutoReviewRemote(local, async (body, callerCurrent) => {
        if (disposed) return { status: 410, body: '' }
        if (body === 'get' || body === 'enable:' + switchRevision) {
          if (!await checkProviders()) return reply(409)
          if (!callerCurrent()) return { status: 401, body: '' }
        }
        if (body === 'get') return reply(200)
        if (closing || !callerCurrent()) return reply(409)
        if (body === 'enable:' + switchRevision && !stop && !cleanupFailed && conflict === false) {
          stop = reviewer.start(local, { selection, revoke })
          changeSwitch()
        } else if (body === 'disable:' + switchRevision && stop) await disable()
        else return reply(409)
        return reply(cleanupFailed ? 503 : 200)
      }, session => {
        const grant = grants.get(session)
        const active = grant !== undefined && current(session, grant)
        const fact = permissionRevision(session)
        const agent = agents.get(session.header.id)
        const ready = !grants.has(session) && !closing && !disposed && !cleanupFailed && !!stop && conflict === false &&
          !presets.names.includes('auto') && !!fact && agent?.session === session && agent.status === 'idle' &&
          agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0
        return { owns: active, ready, revision, activation: active ? grant.activation : undefined,
          ...(grants.has(session) ? { leave: () => { revoke(session); return true } } : {}),
          ...(ready ? { enter(stillAuthorized: () => boolean, until: AbortSignal) {
            if (!stop || closing || disposed || cleanupFailed || conflict !== false || presets.names.includes('auto') || until.aborted ||
                !stillAuthorized() || !agent || agents.get(session.header.id) !== agent || agent.status !== 'idle' ||
                agent.inbox.nextTurn.length !== 0 || agent.inbox.nextStep.length !== 0 || grants.has(session) ||
                !fact || fact !== permissionRevision(session)) return false
            const cancel = () => revoke(session)
            until.addEventListener('abort', cancel, { once: true })
            grants.set(session, { activation: randomUUID(), stillAuthorized, permissionRevision: fact, until,
              remove: () => until.removeEventListener('abort', cancel) })
            revision = randomUUID()
            return true
          } } : {}) }
      })
      return async () => { disposed = true; clearInterval(tick); await disable() }
    })
  })
}
