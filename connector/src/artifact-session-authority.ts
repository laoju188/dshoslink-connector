import { randomUUID } from 'node:crypto'
import { lstatSync, type BigIntStats } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { artifactReadOwner, type ArtifactReadTarget } from './artifact-read-contract.js'
import type { DshQueueIdentityLease } from './dsh-message-queue-identity.js'

const principalKind = 'dshos-link-artifact-reader'
const projectionAction = 'session/projections'

export type ArtifactIdentityLease = Pick<DshQueueIdentityLease, 'identity' | 'assertCurrent'>
type SessionScope = Pick<ArtifactReadTarget, 'workspaceId' | 'sessionId'>

export interface ArtifactSessionLease extends SessionScope {
  readonly ownerScope: string
  readonly identity: ArtifactIdentityLease['identity']
  readonly sessionCreatedAt: number
  readonly asOfSeq: number
  assertCurrent(): void
}

const issued = new WeakSet<ArtifactSessionLease>()

export function isArtifactSessionLease(lease: ArtifactSessionLease): boolean {
  return issued.has(lease)
}

// Like the Gateway, compare the service behind its call-scoped Cordis proxy.
export function hostServiceIdentity(service: unknown): unknown {
  return service && typeof service === 'object' ? Reflect.get(service, symbols.original) ?? service : service
}

interface Peer {
  readonly principal: object
  readonly signal: AbortSignal
  dispose(): Promise<void>
}

interface ResourceBinding {
  readonly resource: { readonly kind: 'session'; readonly id: string }
  readonly role: { readonly name: string; readonly resource: 'session'; readonly actions: readonly string[] }
}

interface Access {
  registerPolicy(kind: string, policy: { bindings(principal: object): readonly ResourceBinding[] }): () => void
}
interface Connection {
  createPeer(options: { principal: object; interactions: 'none' }): Peer
}
interface Gateway {
  invoke(request: { namespace: 'session'; method: 'projections'; args: { request: { sessionId: string } };
    peer: Peer; signal?: AbortSignal }): Promise<unknown>
}
interface Workspaces {
  list(): readonly { readonly id: string; readonly sessionIds: readonly string[] }[]
}
interface StoredSessions {
  readonly name?: string
  readonly identity?: symbol
  stat(sessionId: string, options: { signal: AbortSignal }): Promise<StoredSession | undefined>
}

interface StoredSession {
  readonly header: { readonly id: string; readonly createdAt: number; readonly origin?: string }
  readonly formatStatus?: string
  readonly revision?: string
  readonly location?: { readonly kind: string; readonly path?: string }
}
interface LiveSessions {
  get(sessionId: string): { readonly header: { readonly id: string; readonly createdAt: number } } | undefined
}

function currentWorkspace(registry: Workspaces, sessionId: string): string | undefined {
  let workspace = ''
  for (const item of registry.list()) {
    if (!item.sessionIds.includes(sessionId)) continue
    if (workspace !== '' || typeof item.id !== 'string' || item.id === '') return
    workspace = item.id
  }
  return workspace
}

function sequenced(value: unknown, allowEmpty: boolean): value is { asOfSeq: number } {
  if (value === null || typeof value !== 'object') return false
  const projection = value as { kind?: unknown; asOfSeq?: unknown }
  return projection.kind === 'sequenced' && typeof projection.asOfSeq === 'number' &&
    Number.isSafeInteger(projection.asOfSeq) && projection.asOfSeq >= (allowEmpty ? -1 : 0)
}

export function isArtifactJsonlPersistence(value: unknown): boolean {
  const stored = hostServiceIdentity(value) as Partial<StoredSessions> | undefined
  // The alpha.3 SessionPersistence base keeps the symbol but no longer exposes the backend's name.
  return (stored?.name === 'session-persistence-jsonl' || stored?.constructor?.name === 'JsonlSessionPersistence') &&
    typeof stored.identity === 'symbol' &&
    typeof stored.stat === 'function'
}

function revisionOf(file: BigIntStats): string {
  // DSH 0.2.2-rc.3 JSONL's change token for a materialized, current-format Session.
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs
}

function pinSessionLog(stored: StoredSession, allowAppend: boolean): (() => boolean) | undefined {
  const path = stored.location?.path
  if (stored.location?.kind !== 'jsonl' || stored.formatStatus !== 'current' ||
    typeof path !== 'string' || !isAbsolute(path) || typeof stored.revision !== 'string') return
  const directory = dirname(path)
  const parent = lstatSync(directory, { bigint: true })
  const file = lstatSync(path, { bigint: true })
  if (!parent.isDirectory() || !file.isFile() || revisionOf(file) !== stored.revision) return
  const parentRevision = revisionOf(parent)
  let observed = file
  return () => {
    const current = lstatSync(path, { bigint: true })
    const currentParent = lstatSync(directory, { bigint: true })
    if (!current.isFile() || !currentParent.isDirectory()) return false
    if (!allowAppend) return revisionOf(current) === stored.revision && revisionOf(currentParent) === parentRevision
    // A live role opens a turn before the first-step hook can admit its input.
    // The official writer can persist that turn start while the hook is waiting.
    if (!sameFileIdentity(file, current) || !sameFileIdentity(parent, currentParent) || current.size < observed.size) return false
    if (current.size === observed.size && revisionOf(current) !== revisionOf(observed)) return false
    observed = current
    return true
  }
}

/** Owns the in-process policy for checking one exact session through the official Gateway.
 * The callers supply the existing verified Link binding lease. This has no chat or mutation grant. */
export function createArtifactSessionAuthority(ctx: Pick<Context, 'get' | 'on'>, requireDurableLog = false,
  policyKind = principalKind) {
  const access = ctx.get('remoteAccess') as Access | undefined
  const connection = ctx.get('connection') as Connection | undefined
  const gateway = ctx.get('typertGateway') as Gateway | undefined
  const workspaces = ctx.get('workspaceRegistry') as Workspaces | undefined
  const stored = ctx.get('sessionPersistence') as StoredSessions | undefined
  const live = ctx.get('sessions') as LiveSessions | undefined
  if (typeof access?.registerPolicy !== 'function' || typeof connection?.createPeer !== 'function' ||
    typeof gateway?.invoke !== 'function' || typeof workspaces?.list !== 'function' || typeof stored?.stat !== 'function' ||
    (requireDurableLog && !isArtifactJsonlPersistence(stored))) return
  const storageIdentity = stored.identity
  const grants = new Map<object, { current: () => boolean; binding: ResourceBinding }>()
  const lifetime = new AbortController()
  const services = Object.entries({
    remoteAccess: access, connection, typertGateway: gateway, workspaceRegistry: workspaces, sessionPersistence: stored, sessions: live,
  }).map(([name, service]) => [name, hostServiceIdentity(service)] as const)
  let workspaceEpoch = 0
  const remove = access.registerPolicy(policyKind, {
    bindings(principal) {
      const grant = grants.get(principal)
      return grant?.current() ? [grant.binding] : []
    },
  })
  // Any committed workspace membership edit expires the short-lived read lease.
  // Rechecking the current registry below also covers changes before the event is published.
  let removeWorkspaceListener: () => void
  try {
    removeWorkspaceListener = (ctx.on as (event: string, listener: (change: { domain?: string; table?: string }) => void) => () => void)(
      'domain/changed', change => {
        if (change?.domain === 'workspace' && (change.table === 'workspaces' || change.table === '')) workspaceEpoch++
      })
  } catch (error) { remove(); throw error }

  return {
    workspaceFor(sessionId: string): string | undefined {
      return lifetime.signal.aborted ? undefined : currentWorkspace(workspaces, sessionId)
    },
    async authorize(identity: ArtifactIdentityLease, scope: SessionScope, signal?: AbortSignal,
      options?: { readonly allowEmptyProjection?: boolean; readonly requireDurableLog?: boolean | 'append' }): Promise<ArtifactSessionLease | undefined> {
      const { workspaceId, sessionId } = scope
      const ownerScope = artifactReadOwner(identity.identity, { workspaceId, sessionId })
      if (!ownerScope) return
      const requestSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      const expectedWorkspaceEpoch = workspaceEpoch
      let revoked = false
      let sessionCreatedAt: number | undefined
      let logCurrent: (() => boolean) | undefined
      const current = () => {
        if (revoked) return false
        try {
          identity.assertCurrent()
          const liveHeader = live?.get(sessionId)?.header
          if (!requestSignal.aborted && workspaceEpoch === expectedWorkspaceEpoch &&
            services.every(([name, expected]) => hostServiceIdentity(ctx.get(name)) === expected) &&
            stored.identity === storageIdentity && (logCurrent === undefined || logCurrent()) &&
            (sessionCreatedAt === undefined || !liveHeader || (liveHeader.id === sessionId && liveHeader.createdAt === sessionCreatedAt)) &&
            currentWorkspace(workspaces, sessionId) === workspaceId) return true
        } catch { /* Unavailable identity or host data is not an authorization. */ }
        revoked = true
        return false
      }
      if (!current()) return
      const principal = Object.freeze({ kind: policyKind, id: randomUUID() })
      const binding: ResourceBinding = { resource: { kind: 'session', id: sessionId },
        role: { name: policyKind, resource: 'session', actions: [projectionAction] } }
      let peer: Peer | undefined
      let accepted = false
      let asOfSeq: number | undefined
      try {
        grants.set(principal, { binding, current })
        peer = connection.createPeer({ principal, interactions: 'none' })
        if (peer.principal !== principal || peer.signal.aborted) return
        const result = await gateway.invoke({ namespace: 'session', method: 'projections',
          args: { request: { sessionId } }, peer, signal: requestSignal })
        if (sequenced(result, !requireDurableLog && options?.allowEmptyProjection === true) && current()) {
          asOfSeq = result.asOfSeq
          // The empty projection is only useful while the verified header-only
          // log remains in place. Artifact readers still require a nonempty log.
          const pinLog = requireDurableLog || options?.requireDurableLog === true ||
            options?.requireDurableLog === 'append' || asOfSeq === -1
          const snapshot = await stored.stat(sessionId, { signal: requestSignal })
          const header = snapshot?.header
          if (header?.id === sessionId && header.origin !== 'subagent' &&
            Number.isSafeInteger(header.createdAt) && header.createdAt >= 0) sessionCreatedAt = header.createdAt
          if (pinLog && snapshot) logCurrent = pinSessionLog(snapshot,
            options?.requireDurableLog === 'append' && asOfSeq >= 0)
          accepted = sessionCreatedAt !== undefined && (!pinLog || logCurrent !== undefined) && current()
        }
      } catch { return }
      finally {
        grants.delete(principal)
        try { await peer?.dispose() } catch { accepted = false }
      }
      if (!accepted || sessionCreatedAt === undefined || asOfSeq === undefined || !current()) return
      const lease: ArtifactSessionLease = Object.freeze({ workspaceId, sessionId, ownerScope, sessionCreatedAt, asOfSeq,
        identity: Object.freeze({ ...identity.identity }), assertCurrent() {
        if (!current()) throw Error('artifact_session_authorization_changed')
      } })
      issued.add(lease)
      return lease
    },
    close() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      grants.clear()
      try { removeWorkspaceListener() } finally { remove() }
    },
  }
}
