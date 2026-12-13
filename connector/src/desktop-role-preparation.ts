import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactSessionLease } from './artifact-session-authority.js'
import type { DesktopFeatureResult, DesktopRoleRequest } from './desktop-feature-contract.js'
import { openPrivateDatabase, readPrivateDatabase, writeTransaction } from './private-sqlite.js'
import { roleInstruction, type loadRoleCatalog } from './role-catalog.js'
import type { ParentTaskPersistence } from './session-task-parent.js'
import { taskDigest } from './session-task-receipts.js'

const filename = 'desktop-role-preparations-v1.sqlite'
const schema = `CREATE TABLE desktop_role_preparation (
  ownerScope TEXT NOT NULL, sessionId TEXT NOT NULL, sessionCreatedAt INTEGER NOT NULL,
  operationId TEXT NOT NULL, roleId TEXT NOT NULL, roleVersion TEXT NOT NULL,
  PRIMARY KEY(ownerScope, sessionId, sessionCreatedAt, operationId)
) STRICT;`
const tokenMigration = 'ALTER TABLE desktop_role_preparation ADD COLUMN nativeToken TEXT;'
const requestMigration = `
  ALTER TABLE desktop_role_preparation ADD COLUMN nativeRequestId TEXT;
  ALTER TABLE desktop_role_preparation ADD COLUMN textDigest TEXT;
  CREATE UNIQUE INDEX role_native_request ON desktop_role_preparation
    (ownerScope, sessionId, sessionCreatedAt, nativeRequestId) WHERE nativeRequestId IS NOT NULL;`

type NativeIdentity = { requestId: string; textDigest: string } | { legacyToken: string }

function record(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>
}

async function readNativeRole(lease: ArtifactSessionLease, operationId: string, identity: NativeIdentity,
  persistence: ParentTaskPersistence, signal: AbortSignal): Promise<DesktopFeatureResult> {
  const handle = await persistence.open(lease.sessionId, 'read', { signal })
  try {
    lease.assertCurrent()
    if (handle.id !== lease.sessionId || handle.header.createdAt !== lease.sessionCreatedAt ||
      handle.header.id !== lease.sessionId || handle.header.origin === 'subagent') return { status: 'unknown' }
    const matches = new Map<string, { requestId: string; userSeq?: number }>()
    const { events } = await handle.read(handle.inheritedEventCount, undefined, { signal })
    for (const [index, value] of events.entries()) {
      const event = record(value), data = record(event?.data)
      if (event?.seq !== handle.inheritedEventCount + index) return { status: 'unknown' }
      const messages = event.type === 'user/message' ? [data]
        : event.type === 'agent/inbox/spliced' && Array.isArray(data?.inserted) ? data.inserted : []
      for (const raw of messages) {
        const message = record(raw), source = record(message?.source)
        if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || typeof message?.id !== 'string' ||
          message.role !== 'user' || !Array.isArray(message.content)) continue
        if ('requestId' in identity && (source.rpcId !== identity.requestId || source.principal !== undefined)) continue
        const text = message.content.flatMap(block => {
          const content = record(block)
          return content?.type === 'text' && typeof content.text === 'string' ? [content.text] : []
        }).join('\n')
        if ('requestId' in identity) {
          if (taskDigest(text) !== identity.textDigest) return { status: 'unknown' }
        } else {
          const marker = `[[dshos-link-role:${identity.legacyToken}]]`
          if (!text.includes(marker)) continue
          if (text.indexOf(marker) !== text.lastIndexOf(marker)) return { status: 'unknown' }
        }
        const previous = matches.get(message.id)
        if (previous && previous.requestId !== source.rpcId) return { status: 'unknown' }
        matches.set(message.id, event.type === 'user/message'
          ? { requestId: source.rpcId, userSeq: index + handle.inheritedEventCount }
          : previous ?? { requestId: source.rpcId })
        if (matches.size > 1) return { status: 'unknown' }
      }
    }
    lease.assertCurrent()
    for (const [messageId, outcome] of matches) {
      return { status: 'sent', operationId, sessionId: lease.sessionId, messageId, ...outcome }
    }
    return { status: 'unknown' }
  } finally { await handle.close() }
}

async function readLedger(profile: string): Promise<{ db: DatabaseSync; version: number } | undefined> {
  for (const version of [3, 2, 1]) {
    try { return { db: await readPrivateDatabase(profile, filename, version), version } }
    catch (error) {
      const failure = error as { code?: string; message?: string }
      if (failure.code === 'ENOENT') return
      if (failure.message !== 'private_database_version' || version === 1) throw error
    }
  }
}

/** The native prompt id is reserved before dispatch. A serializer that ran
 * before that boundary leaves the operation available for another manual send. */
export async function prepareDesktopRole(profile: string, lease: ArtifactSessionLease, request: DesktopRoleRequest,
  catalog: ReturnType<typeof loadRoleCatalog> | undefined, persistence: ParentTaskPersistence, signal: AbortSignal,
  available: () => boolean = () => true): Promise<DesktopFeatureResult> {
  const selected = request.method === 'roles.prepare'
    ? catalog?.resolve(request.roleId, request.roleVersion) : undefined
  if (request.method === 'roles.prepare' && !selected) return { status: 'role-changed' }
  lease.assertCurrent()
  const ledger = request.method === 'roles.prepare' || request.method === 'roles.bind'
    ? { db: await openPrivateDatabase(profile, filename, schema, tokenMigration, requestMigration), version: 3 }
    : await readLedger(profile)
  if (!ledger) return { status: 'unknown' }
  const { db, version } = ledger
  try {
    const key = [lease.ownerScope, lease.sessionId, lease.sessionCreatedAt, request.operationId] as const
    const read = () => db.prepare(`SELECT roleId, roleVersion, ${version > 1 ? 'nativeToken' : 'NULL AS nativeToken'},
      ${version > 2 ? 'nativeRequestId, textDigest' : 'NULL AS nativeRequestId, NULL AS textDigest'} FROM desktop_role_preparation
      WHERE ownerScope=? AND sessionId=? AND sessionCreatedAt=? AND operationId=?`).get(...key)
    lease.assertCurrent()
    if (!available()) return { status: 'unavailable' }
    const row = request.method === 'roles.prepare' ? writeTransaction(db, () => {
      lease.assertCurrent()
      db.prepare(`INSERT OR IGNORE INTO desktop_role_preparation
        (ownerScope, sessionId, sessionCreatedAt, operationId, roleId, roleVersion) VALUES(?,?,?,?,?,?)`)
        .run(...key, request.roleId, request.roleVersion)
      return read()
    }) : read()
    lease.assertCurrent()
    if (!row) return { status: 'unknown' }
    const { roleId, roleVersion } = row
    if (typeof roleId !== 'string' || typeof roleVersion !== 'string') return { status: 'unknown' }
    if (request.method === 'roles.prepare' && (roleId !== request.roleId || roleVersion !== request.roleVersion)) {
      return { status: 'conflict' }
    }
    if (request.method === 'roles.sent') {
      if (typeof row.nativeRequestId === 'string' && typeof row.textDigest === 'string') {
        return await readNativeRole(lease, request.operationId,
          { requestId: row.nativeRequestId, textDigest: row.textDigest }, persistence, signal)
      }
      if (typeof row.nativeToken === 'string' && /^[0-9a-f]{48}$/.test(row.nativeToken)) {
        return await readNativeRole(lease, request.operationId, { legacyToken: row.nativeToken }, persistence, signal)
      }
      return row.nativeRequestId === null && row.nativeToken === null ? { status: 'not-dispatched' } : { status: 'unknown' }
    }
    const instruction = catalog && roleInstruction(catalog, roleId, roleVersion)
    if (!instruction) return { status: 'role-changed' }
    if (request.method === 'roles.bind') {
      const bound = writeTransaction(db, () => {
        lease.assertCurrent()
        return db.prepare(`UPDATE OR IGNORE desktop_role_preparation SET nativeRequestId=?, textDigest=?
          WHERE ownerScope=? AND sessionId=? AND sessionCreatedAt=? AND operationId=?
          AND nativeToken IS NULL AND nativeRequestId IS NULL`)
          .run(request.requestId, request.textDigest, ...key).changes === 1
      })
      if (!bound) return { status: 'unknown' }
      return { status: 'bound', operationId: request.operationId, sessionId: lease.sessionId, requestId: request.requestId }
    }
    if (request.method === 'roles.serialize' && (row.nativeRequestId !== null || row.nativeToken !== null)) return { status: 'unknown' }
    return { status: 'prepared', operationId: request.operationId, sessionId: lease.sessionId, roleId, roleVersion,
      instruction }
  } finally { db.close() }
}
