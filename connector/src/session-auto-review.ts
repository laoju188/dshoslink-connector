import { isDsh030Host, supportsGuardedSessions } from './connector-metadata.js'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { DshQueueIdentityLease } from './dsh-message-queue-identity.js'
import type { PairingV1HttpRequest, PairingV1HttpResponse } from './pairing-backend.js'
import { openPrivateDatabase, readPrivateDatabase, writeTransaction } from './private-sqlite.js'
import { MAX_SESSION_ID_CHARS } from './session-list.js'
import type { SessionTaskAuthorizer } from './session-task-service.js'
import { readRuntimeDshVersion } from './runtime-version.js'

export const SESSION_AUTO_REVIEW_PATH = '/dshos/v1/session-auto-review'
export const MAX_AUTO_REVIEW_REQUEST_BYTES = 4096
const MAX_RESPONSE_BYTES = 8192
const DATABASE = 'session-auto-review-v1.sqlite'
const MAX_OPERATIONS = 20_000
const SCHEMA = `CREATE TABLE operation (
  owner TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL, fingerprint TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('applied', 'rejected', 'unknown')), PRIMARY KEY(owner, id)
) STRICT;`
const baseKeys = ['type', 'protocolVersion', 'sessionId', 'action']
const opaque = /^[A-Za-z0-9_-]{1,128}$/u
const operationId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const decode = new TextDecoder('utf-8', { fatal: true })
type Change = { action: 'set'; sessionId: string; operationId: string; target: 'auto' | 'manual'; revision: string; confirmation?: string }
type Action = Change | { action: 'read'; sessionId: string } | { action: 'query'; sessionId: string; operationId: string }
type Outcome = 'applied' | 'rejected' | 'unknown'
type Snapshot = { instance: string; mode: 'manual' | 'auto' | 'other' | 'unknown'; reason: 'unavailable' | 'unsupported' | 'conflict' | 'disabled' | 'busy' | 'ready'; revision: string;
  activation?: string; provider?: string; model?: string; enter?: (trusted: () => boolean, until: AbortSignal) => boolean; leave?: () => boolean }
type PassiveStatus = Pick<Snapshot, 'instance' | 'mode' | 'reason' | 'revision'>
export interface AutoReviewStatusSource {
  (sessionId: string): Snapshot | undefined
  inspectStored?(sessionId: string, signal?: AbortSignal): Promise<(() => PassiveStatus | undefined) | undefined>
}
export interface SessionAutoReviewDependencies {
  readonly source: AutoReviewStatusSource
  readonly directory: string
  loadIdentity(): Promise<DshQueueIdentityLease>
}

function parse(bytes: Uint8Array): Action | undefined {
  try {
    const raw = decode.decode(bytes)
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.type !== 'session-auto-review' ||
        value.protocolVersion !== 1 || typeof value.sessionId !== 'string' || value.sessionId.length < 1 ||
        value.sessionId.length > MAX_SESSION_ID_CHARS || /[\p{Cc}]/u.test(value.sessionId)) return
    const keys = [...raw.matchAll(/("(?:[^"\\]|\\.)*")\s*:/gu)].map(match => JSON.parse(match[1]!))
    const expected = [...baseKeys]
    if (value.action === 'query' || value.action === 'set') {
      expected.push('operationId')
      if (typeof value.operationId !== 'string' || !operationId.test(value.operationId)) return
    }
    if (value.action === 'set') {
      expected.push('target', 'revision')
      if ((value.target !== 'manual' && value.target !== 'auto') || typeof value.revision !== 'string' || !opaque.test(value.revision)) return
      if (value.target === 'auto') {
        expected.push('confirmation')
        if (typeof value.confirmation !== 'string' || value.confirmation.length < 16 || !opaque.test(value.confirmation)) return
      }
    } else if (value.action !== 'read' && value.action !== 'query') return
    if (keys.length !== expected.length || new Set(keys).size !== keys.length || !expected.every(key => Object.hasOwn(value, key))) return
    return value as Action
  } catch { return undefined }
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const empty = (status: number): PairingV1HttpResponse => ({ status, body: '' })
const confirmations = new WeakMap<SessionAutoReviewDependencies, Map<string, { scope: string; expires: number }>>()

function reserveCapacityExit(db: DatabaseSync, latest: Snapshot): boolean {
  if (latest.mode !== 'auto' || !latest.activation || !latest.leave) return false
  // One additional receipt per exact live Link grant. Even failed exits
  // cannot use the same activation to grow the history.
  db.exec(`CREATE TABLE IF NOT EXISTS capacity_exit (
    activation TEXT NOT NULL PRIMARY KEY
  ) STRICT`)
  return db.prepare('INSERT OR IGNORE INTO capacity_exit VALUES(?)').run(latest.activation).changes === 1
}

function ordinaryCapacity(db: DatabaseSync): boolean {
  return !db.prepare('SELECT 1 FROM operation LIMIT 1 OFFSET ?').get(MAX_OPERATIONS - 1)
}

async function canOfferEntry(directory: string): Promise<boolean> {
  let db: DatabaseSync | undefined
  try {
    db = await readPrivateDatabase(directory, DATABASE, 1)
    return ordinaryCapacity(db)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  } finally { db?.close() }
}

export async function handleSessionAutoReview(request: PairingV1HttpRequest, authorizer: SessionTaskAuthorizer,
  deps: SessionAutoReviewDependencies, routeInstance: string, route: 'lan' | 'relay'): Promise<PairingV1HttpResponse> {
  if (request.method !== 'POST') return empty(405)
  if (request.path !== SESSION_AUTO_REVIEW_PATH || request.contentType !== 'application/json') return empty(400)
  if (request.body.byteLength > MAX_AUTO_REVIEW_REQUEST_BYTES) return empty(413)
  const action = parse(request.body)
  if (!action) return empty(400)
  const binding = () => authorizer.authorizePairing?.(request.authorization, request.connectionGeneration)
  let trusted = () => false
  try {
    const admitted = binding()
    if (!admitted || request.signal?.aborted) return empty(401)
    const authority = authorizer.captureAutoReviewAuthority?.(request.authorization, request.connectionGeneration)
    const canEnable = () => authority !== undefined && !authority.signal.aborted && authority.current()
    const lease = await deps.loadIdentity()
    trusted = () => {
      if (request.signal?.aborted) return false
      try {
        const active = binding()
        if (!active || active.pairingId !== admitted.pairingId || active.mobilePublicKeyRaw !== admitted.mobilePublicKeyRaw ||
            lease.identity.pairingId !== admitted.pairingId) return false
        lease.assertCurrent()
        return true
      } catch { return false }
    }
    if (!trusted()) return empty(401)
    const live = deps.source(action.sessionId)
    // A stored session may answer reads and receipt lookups, never a change.
    let stored: (() => PassiveStatus | undefined) | undefined
    if (!live && action.action !== 'set' && deps.source.inspectStored) {
      stored = await deps.source.inspectStored(action.sessionId, request.signal)
      if (!trusted()) return empty(401)
    }
    const original: Snapshot | undefined = live ?? stored?.()
    if (!original) return empty(403)
    const readStatus = (): Snapshot | undefined => stored ? stored() : deps.source(action.sessionId)
    const current = () => trusted() && readStatus()?.instance === original.instance
    const containFailedExit = () => {
      // Revoke a still-current authorization if its manual exit cannot be
      // journaled. The caller still receives an error, with no applied claim.
      if (action.action !== 'set' || action.target !== 'manual' || !original.activation || !trusted()) return
      const live = deps.source(action.sessionId)
      if (live?.instance === original.instance && live.activation === original.activation &&
          live.revision === action.revision && live.mode === 'auto') live.leave?.()
    }
    const owner = hash([lease.identity.accountBindingId, lease.identity.computerId, admitted.pairingId, admitted.mobilePublicKeyRaw])
    // Request-generation scope is used only when deciding a new entry. Queries
    // and idempotent retransmits belong to the original paired identity.
    const scopeOf = (snapshot: Snapshot) => hash([owner, routeInstance, request.connectionGeneration, request.authorization, snapshot.instance, snapshot.revision])
    const tickets = confirmations.get(deps) ?? new Map()
    confirmations.set(deps, tickets)
    let outcome: Outcome = 'unknown'
    if (action.action !== 'read') {
      const db = action.action === 'set' ? await openPrivateDatabase(deps.directory, DATABASE, SCHEMA).catch(error => {
        containFailedExit()
        throw error
      }) :
        await readPrivateDatabase(deps.directory, DATABASE, 1).catch(error => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
      try {
        if (!current()) return empty(401)
        if (db) {
          const lookup = () => db.prepare('SELECT session, fingerprint, outcome FROM operation WHERE owner=? AND id=?').get(owner, action.operationId)
          if (action.action === 'query') {
            const row = lookup()
            if (row?.session === original.instance) outcome = row.outcome as Outcome
          } else {
            const result = writeTransaction(db, () => {
              const latest = deps.source(action.sessionId)
              if (!trusted() || latest?.instance !== original.instance) return 'unauthorized'
              const fingerprint = hash([action.target, action.revision, action.confirmation ?? null])
              const existing = lookup()
              if (existing) return existing.session === original.instance && existing.fingerprint === fingerprint
                ? existing.outcome as Outcome : 'conflict'
              const ticket = action.confirmation === undefined ? undefined : tickets.get(action.confirmation)
              const valid = latest.revision === action.revision && (action.target === 'manual' ||
                (canEnable() && ticket?.scope === scopeOf(latest) && ticket.expires > performance.now() && latest.enter !== undefined))
              if (!ordinaryCapacity(db) && !(valid && action.target === 'manual' && reserveCapacityExit(db, latest))) return 'unavailable'
              if (action.confirmation !== undefined && ticket?.scope === scopeOf(latest)) tickets.delete(action.confirmation)
              // A committed reservation precedes the normal host effect. If the
              // process stops here, query preserves the unknown result.
              const inserted = db.prepare('INSERT INTO operation VALUES (?, ?, ?, ?, ?)')
                .run(owner, action.operationId, original.instance, fingerprint, valid ? 'unknown' : 'rejected')
              if (inserted.changes !== 1) throw Error('auto_review_reservation_unconfirmed')
              return valid ? 'reserved' : 'rejected'
            })
            if (result === 'conflict') return empty(409)
            if (result === 'unauthorized') return empty(401)
              if (result === 'unavailable') {
                containFailedExit()
                return empty(503)
              }
            if (result === 'reserved') {
              const latest = deps.source(action.sessionId)
              const applicable = current() && latest?.revision === action.revision
              const stillAuthorized = () => {
                try {
                  lease.assertCurrent()
                  return canEnable()
                } catch { return false }
              }
              // Current request authentication is still required at the write
              // boundary. Subsequent tool calls use the captured authority.
              const done = applicable && (action.target === 'auto' ? authority && latest?.enter?.(stillAuthorized, authority.signal) :
                latest?.mode === 'manual' || latest?.leave?.())
              outcome = done ? 'applied' : 'rejected'
              try {
                if (db.prepare('UPDATE operation SET outcome=? WHERE owner=? AND id=?')
                  .run(outcome, owner, action.operationId).changes !== 1) throw Error('auto_review_outcome_unconfirmed')
              } catch (error) {
                if (done && action.target === 'auto') deps.source(action.sessionId)?.leave?.()
                throw error
              }
            } else outcome = result
          }
        }
      } catch (error) {
        containFailedExit()
        throw error
      } finally { db?.close() }
    }
    let snapshot = readStatus()
    if (!trusted() || snapshot?.instance !== original.instance) return empty(401)
    const ready = (value: Snapshot) => canEnable() && value.mode === 'manual' &&
      value.enter !== undefined && !!value.provider && !!value.model
    let available = false
    let capacityUnavailable = false
    if (ready(snapshot)) {
      const hasCapacity = await canOfferEntry(deps.directory)
      const latest = deps.source(action.sessionId)
      if (!trusted() || latest?.instance !== original.instance) return empty(401)
      available = hasCapacity && latest.revision === snapshot.revision && ready(latest)
      capacityUnavailable = !hasCapacity
      snapshot = latest
    }
    let extra = {}
    if (action.action === 'read' && available) {
      const now = performance.now()
      for (const [id, ticket] of tickets) if (ticket.expires <= now) tickets.delete(id)
      if (tickets.size >= 128) tickets.delete(tickets.keys().next().value!)
      const confirmation = randomUUID()
      tickets.set(confirmation, { scope: scopeOf(snapshot), expires: now + 60_000 })
      extra = { confirmation, validForMs: 60_000, provider: snapshot.provider, model: snapshot.model }
    }
    const body = JSON.stringify({ type: 'session-auto-review-result', protocolVersion: 1, sessionId: action.sessionId,
      mode: snapshot.mode, available, reason: snapshot.mode === 'manual' && snapshot.reason === 'ready' && !available
        ? (route === 'relay' && !capacityUnavailable ? 'unsupported' : 'unavailable') : snapshot.reason,
      revision: snapshot.revision, ...extra,
      ...(action.action !== 'read' ? { operationId: action.operationId, outcome } : {}) })
    return Buffer.byteLength(body) <= MAX_RESPONSE_BYTES ? { status: 200, contentType: 'application/json', body, canDeliver: current } : empty(503)
  } catch { return empty(trusted() ? 503 : 401) }
}

interface LiveSession {
  header: { id: string; createdAt: number; origin?: string; cwd?: string }
  snapshotEvents(): readonly { type: string; data?: { preset?: string }; seq: number; time: number }[]
  requestHeader?(): { config: { model: string; provider: string } } | undefined
}

interface StoredObservation {
  source: string
  header?: LiveSession['header']
  cursor: number
  projections?: {
    asOfSeq: number
    meta?: { permissions?: { registered: boolean; error: boolean; stateVersion: number; seq: number } }
    values?: { permissions?: { currentValue: string } }
  }
  [Symbol.dispose](): void
}

// In rc.1 only the effective permission selection is a public projection.
// Resolve its configured policies through the same host. A stored session
// cannot supply a live model, a confirmation or a mode change.
function observedPolicy(ctx: Context, observed: StoredObservation, instance: string): PassiveStatus {
  const view = observed.projections
  const meta = view?.meta?.permissions
  const preset = view?.values?.permissions?.currentValue
  let mode: PassiveStatus['mode'] = 'unknown'
  if (Number.isSafeInteger(observed.cursor) && view?.asOfSeq === observed.cursor &&
      meta?.registered === true && meta.error === false && meta.stateVersion === 2 &&
      Number.isSafeInteger(meta.seq) && meta.seq <= observed.cursor && typeof preset === 'string' && preset) {
    if (preset === 'read-only' || preset === 'workspace-write') {
      const service = ctx.get('permissionPresets') as { resolve?(name: string): { sandbox: string; approval: string } } | undefined
      const spec = service?.resolve?.(preset)
      if (spec?.sandbox && spec.approval) mode = spec.sandbox === preset && spec.approval === 'ask' ? 'manual' : 'other'
    } else mode = 'other'
  }
  return { instance, mode, reason: mode === 'other' ? 'conflict' : 'unavailable',
    revision: hash(['observed', instance, observed.cursor, mode]) }
}

export function createAutoReviewStatusSource(ctx: Context): AutoReviewStatusSource {
  function workspace(sessionId: string) {
    const registry = ctx.get('workspaceRegistry') as { list(): readonly { id: string; path?: string; sessionIds: readonly string[] }[];
      archivedSessionIds?: readonly string[] } | undefined
    const memberships = registry?.list().filter(item => item.sessionIds.includes(sessionId))
    if (memberships?.length !== 1 || !memberships[0]?.id || registry?.archivedSessionIds?.includes(sessionId)) return
    return memberships[0]
  }
  const sessions = () => ctx.get('sessions') as { get(id: string): LiveSession | undefined } | undefined
  function status(sessionId: string, workspaceId: string, session: LiveSession, live: boolean): Snapshot | undefined {
    if (session.header.id !== sessionId || session.header.origin === 'subagent' || !Number.isSafeInteger(session.header.createdAt)) return
    const preset = (ctx.get('permissionPresets') as { current(session: LiveSession): string } | undefined)?.current(session)
    const sandbox = (ctx.get('sandboxPolicy') as { resolve(request: { session: LiveSession }): { mode: string } } | undefined)?.resolve({ session }).mode
    const approval = (ctx.get('approval') as { effectivePolicy(session: LiveSession): string } | undefined)?.effectivePolicy(session)
    const instance = hash([workspaceId, session.header.id, session.header.createdAt])
    const restricted = approval === 'ask' && (sandbox === 'workspace-write' || sandbox === 'read-only')
    const unknown = !preset || !sandbox || !approval
    if (!live) {
      const mode = unknown ? 'unknown' : restricted && preset === sandbox ? 'manual' : 'other'
      return { instance, mode, reason: mode === 'other' ? 'conflict' : 'unavailable',
        revision: hash(['stored', instance, preset, sandbox, approval]) }
    }
    const service = ctx.get('dshosAutoReview') as { state(session: LiveSession): { owns: boolean; ready: boolean; revision: string; activation?: string;
      enter?: Snapshot['enter']; leave?: Snapshot['leave'] } } | undefined
    const guard = service?.state(session)
    const mode = unknown ? 'unknown' : guard?.owns ? 'auto' : preset !== 'auto' && restricted ? 'manual' : 'other'
    const agent = (ctx.get('agents') as { get(id: string): { session: LiveSession; model: { current(): { provider: string; model: string } } } | undefined } | undefined)?.get(sessionId)
    const selection = agent?.session === session ? agent.model.current() : undefined
    const validRoute = !!selection && [selection.provider, selection.model].every(value =>
      typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\p{Cc}]/u.test(value))
    const supported = supportsGuardedSessions(readRuntimeDshVersion())
    const ready = supported && mode === 'manual' && validRoute && !!guard?.ready
    const facts = [instance, preset, sandbox, approval, selection?.provider, selection?.model]
    // An owned grant already checks the permission/model event generation.
    // Ordinary turns and other grants must not invalidate its manual exit.
    const revision = mode === 'auto' && guard?.activation
      ? hash(['link-auto-exit', ...facts, guard.activation])
      : hash([...facts, guard?.revision, session.snapshotEvents().at(-1)?.seq ?? null])
    return { instance, mode, reason: !supported ? 'unsupported' : mode === 'other' ? 'conflict' : ready || mode === 'auto' ? 'ready' : 'unavailable',
      revision,
      ...(ready ? { provider: selection!.provider, model: selection!.model, enter: guard!.enter } : {}),
      activation: guard?.activation, leave: guard?.leave }
  }
  const source: AutoReviewStatusSource = sessionId => {
    const owner = workspace(sessionId)
    const session = owner && sessions()?.get(sessionId)
    return owner && session ? status(sessionId, owner.id, session, true) : undefined
  }
  source.inspectStored = async (sessionId, signal) => {
    const owner = workspace(sessionId)
    const version = readRuntimeDshVersion()
    if (!owner?.path || !supportsGuardedSessions(version)) return
    const query = ctx.get('sessionQuery') as {
      observeSession?(id: string, options: { signal: AbortSignal | undefined }): Promise<StoredObservation>
      inspectSession?(id: string, read: (session: LiveSession) => PassiveStatus | undefined,
        signal?: AbortSignal): Promise<PassiveStatus | undefined>
    } | undefined
    if (!query) return
    const { id, path } = owner
    const stillStored = () => {
      const current = workspace(sessionId)
      const store = sessions()
      return !signal?.aborted && current?.id === id && current.path === path && !!store && !store.get(sessionId)
    }
    if (!stillStored()) return
    let snapshot: PassiveStatus | undefined
    try {
      if (isDsh030Host(version)) {
        if (!query.observeSession) return
        const observed = await query.observeSession(sessionId, { signal })
        try {
          const header = observed.header
          if (observed.source !== 'prepared' || !header || header.id !== sessionId || header.cwd !== path ||
              header.origin === 'subagent' || !Number.isSafeInteger(header.createdAt) || !stillStored()) return
          snapshot = observedPolicy(ctx, observed, hash([id, sessionId, header.createdAt]))
        } finally { observed[Symbol.dispose]() }
      } else {
        // rc.5 lends a prepared Session only for this synchronous callback.
        if (!query.inspectSession) return
        snapshot = await query.inspectSession(sessionId, session =>
          session.header.cwd === path && stillStored() ? status(sessionId, id, session, false) : undefined, signal)
      }
    } catch (error) {
      if ((error as { code?: string })?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return
      throw error
    }
    if (snapshot) return () => stillStored() ? snapshot : undefined
  }
  return source
}
