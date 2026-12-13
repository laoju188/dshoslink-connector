import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { openPrivateDatabase, writeTransaction } from './private-sqlite.js'

const maxOperations = 4096
export const maxTaskTextBytes = 32 * 1024

export interface SessionTaskScope {
  readonly accountBindingId: string
  readonly computerId: string
  readonly bindingId: string
  readonly workspaceId: string
  readonly parentSessionId: string
}

export type SessionTaskKind = 'role' | 'artifact-create' | 'artifact-revise'
export type SessionTaskFamily = 'role' | 'artifact'
export interface SessionTaskInput {
  readonly operationId: string
  readonly kind: SessionTaskKind
  // Digest of the validated role/source version, model route and frozen input.
  readonly inputDigest: string
  readonly text: string
  readonly requestDigest?: string
  readonly execution?: 'parent'
  readonly nativeStep?: true
  readonly parentCreatedAt?: number
}

interface TaskKey { readonly owner: string; readonly operationId: string; readonly scope: string }
export interface SessionTaskIntent extends TaskKey {
  readonly parentSessionId: string
  readonly kind: SessionTaskKind
  readonly childId: string
  readonly inputDigest: string
  readonly promptDigest: string
  readonly execution?: 'child' | 'parent'
}

type Phase = 'pending' | 'held' | 'accepted' | 'not-accepted'
interface TaskRecord extends SessionTaskIntent {
  phase: Phase; messageId: string | null; admissionConfirmed: 0 | 1
  parentCreatedAt: number | null; witnessedMessageId: string | null
  requestDigest: string | null; nativeStep: 0 | 1; nativeOffered: 0 | 1
}
export type AcceptedTask = SessionTaskIntent & { readonly messageId: string; readonly parentCreatedAt: number }
export type SessionTaskReceipt =
  | { readonly status: 'accepted'; readonly childId: string; readonly messageId: string }
  | { readonly status: 'unknown' | 'not-accepted' | 'conflict' | 'unavailable' | 'unauthorized' | 'invalid' }

export type TaskStart = (intent: SessionTaskIntent, confirm: (messageId: string) => void,
  authorized: () => boolean, hold: () => void,
  witness: (parentCreatedAt: number, messageId: string) => void,
  offerNativeStep: () => void) => Promise<void | 'not-accepted'>

export function taskDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function safeId(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value)
}

export function validTaskOperationId(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value
}

function scopeKey(scope: SessionTaskScope): Pick<TaskKey, 'owner' | 'scope'> | undefined {
  const owner = [scope.accountBindingId, scope.computerId, scope.bindingId]
  const andSession = [scope.workspaceId, scope.parentSessionId]
  if (![...owner, scope.parentSessionId].every(safeId)
    || (scope.workspaceId !== '' && !safeId(scope.workspaceId))) return
  return { owner: taskDigest(JSON.stringify(owner)), scope: taskDigest(JSON.stringify(andSession)) }
}

function key(scope: SessionTaskScope, operationId: string): TaskKey | undefined {
  const target = validTaskOperationId(operationId) ? scopeKey(scope) : undefined
  if (target) return { ...target, operationId }
}

function validInput(input: SessionTaskInput): boolean {
  return ['role', 'artifact-create', 'artifact-revise'].includes(input.kind)
    && (input.execution === undefined || input.execution === 'parent')
    && (input.nativeStep === undefined ? input.parentCreatedAt === undefined
      : input.nativeStep === true && input.kind === 'role' && input.execution === 'parent' &&
        Number.isSafeInteger(input.parentCreatedAt) && input.parentCreatedAt! >= 0)
    && typeof input.inputDigest === 'string' && /^[0-9a-f]{64}$/.test(input.inputDigest)
    && (input.requestDigest === undefined || /^[0-9a-f]{64}$/.test(input.requestDigest))
    && typeof input.text === 'string' && input.text.trim().length > 0
    && Buffer.byteLength(input.text) <= maxTaskTextBytes
}

function receipt(record: TaskRecord | undefined): SessionTaskReceipt {
  if (record?.phase === 'accepted' && record.admissionConfirmed === 1 && record.messageId !== null) {
    return { status: 'accepted', childId: record.childId, messageId: record.messageId }
  }
  return { status: record?.phase === 'not-accepted' ? 'not-accepted' : 'unknown' }
}

/** An application-private, versioned identity ledger, with no prompt text. */
export class SessionTaskReceipts {
  private constructor(private readonly db: DatabaseSync,
    private readonly readHostAcceptance?: (intent: SessionTaskIntent, parentCreatedAt: number) => Promise<string | undefined>,
    private readonly nativeRoleInactive?: (sessionId: string) => boolean) {}

  static async open(privateDirectory: string,
    readHostAcceptance?: (intent: SessionTaskIntent, parentCreatedAt: number) => Promise<string | undefined>,
    nativeRoleInactive?: (sessionId: string) => boolean): Promise<SessionTaskReceipts> {
    return new SessionTaskReceipts(await openPrivateDatabase(privateDirectory, 'session-task-receipts-v1.sqlite', `
      CREATE TABLE task_receipt (
        owner TEXT NOT NULL, operationId TEXT NOT NULL, scope TEXT NOT NULL, parentSessionId TEXT NOT NULL,
        childId TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('role', 'artifact-create', 'artifact-revise')),
        inputDigest TEXT NOT NULL, promptDigest TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('pending', 'held', 'accepted', 'not-accepted')), messageId TEXT,
        PRIMARY KEY(owner, operationId), CHECK((phase = 'accepted') = (messageId IS NOT NULL))
      ) STRICT;
      CREATE INDEX task_receipt_scope ON task_receipt(owner, scope, phase);`, `
      ALTER TABLE task_receipt ADD COLUMN admissionConfirmed INTEGER NOT NULL DEFAULT 0
        CHECK(admissionConfirmed IN (0, 1) AND (admissionConfirmed = 0 OR phase = 'accepted'));`,
      `ALTER TABLE task_receipt ADD COLUMN parentCreatedAt INTEGER CHECK(parentCreatedAt >= 0);
       ALTER TABLE task_receipt ADD COLUMN witnessedMessageId TEXT;`,
      'ALTER TABLE task_receipt ADD COLUMN requestDigest TEXT;',
      "ALTER TABLE task_receipt ADD COLUMN execution TEXT NOT NULL DEFAULT 'child' CHECK(execution IN ('child','parent'));",
      'ALTER TABLE task_receipt ADD COLUMN nativeStep INTEGER NOT NULL DEFAULT 0 CHECK(nativeStep IN (0,1));',
      `ALTER TABLE task_receipt ADD COLUMN nativeOffered INTEGER NOT NULL DEFAULT 0 CHECK(nativeOffered IN (0,1));
       UPDATE task_receipt SET nativeOffered=1 WHERE nativeStep=1;`), readHostAcceptance, nativeRoleInactive)
  }

  close(): void { this.db.close() }

  hasArtifactHistory(scope: SessionTaskScope, parentCreatedAt: number): boolean {
    const target = scopeKey(scope)
    if (!target) return false
    return this.db.prepare(`SELECT 1 FROM task_receipt WHERE owner=? AND scope=? AND parentSessionId=?
      AND parentCreatedAt=? AND kind IN ('artifact-create','artifact-revise') LIMIT 1`)
      .get(target.owner, target.scope, scope.parentSessionId, parentCreatedAt) !== undefined
  }

  // The owner and current access check come from a verified connection or
  // local Session, never from a request body. Start is supplied only by an
  // admission binding whose specific operation has been enabled.
  async submit(scope: SessionTaskScope, input: SessionTaskInput, authorized: () => boolean,
    start?: TaskStart): Promise<SessionTaskReceipt> {
    if (!authorized()) return { status: 'unauthorized' }
    const target = key(scope, input.operationId)
    if (!target || !validInput(input)) return { status: 'invalid' }
    try {
      const reserved = this.reserve(target, scope.parentSessionId, input, start !== undefined)
      const family = input.kind === 'role' ? 'role' : 'artifact'
      if ('status' in reserved) return reserved.status === 'unknown'
        ? this.query(scope, family, input.operationId, authorized) : reserved
      const intent = reserved
      if (!authorized()) {
        this.reject(intent)
        return { status: 'unauthorized' }
      }
      try {
        const result = await start!(intent, messageId => {
          if (!authorized()) throw Error('task_receipt_access_changed')
          if (intent.execution === 'parent') throw Error('parent_task_requires_host_evidence')
          this.confirm(intent, messageId)
        }, authorized, () => {
          this.db.prepare("UPDATE task_receipt SET phase='held' WHERE childId=? AND phase='pending'").run(intent.childId)
        }, (parentCreatedAt, messageId) => {
          if (!authorized() || !safeId(messageId) || !Number.isSafeInteger(parentCreatedAt) || parentCreatedAt < 0) throw Error('task_parent_admission')
          const grant = this.db.prepare(`UPDATE task_receipt SET parentCreatedAt=?, witnessedMessageId=?
            WHERE childId=? AND phase='pending' AND witnessedMessageId IS NULL AND (parentCreatedAt IS NULL OR parentCreatedAt=?)`)
            .run(parentCreatedAt, messageId, intent.childId, parentCreatedAt)
          if (grant.changes !== 1) throw Error('task_parent_admission')
        }, () => {
          // The model cannot see this role until this write commits.
          const result = this.db.prepare(`UPDATE task_receipt SET nativeOffered=1
            WHERE childId=? AND phase='pending' AND nativeStep=1 AND nativeOffered=0 AND witnessedMessageId IS NOT NULL`)
            .run(intent.childId)
          if (result.changes !== 1) throw Error('task_native_offer')
        })
        // Only a definitive refusal before host dispatch may return this value.
        if (result === 'not-accepted') this.reject(intent)
      } catch {
        // The adapter may have admitted the task before throwing. Check the
        // original durable receipt and leave everything else pending.
      }
      return this.query(scope, family, input.operationId, authorized)
    } catch {
      return { status: 'unknown' }
    }
  }

  async query(scope: SessionTaskScope, family: SessionTaskFamily, operationId: string,
    authorized: () => boolean, expectedParentCreatedAt?: number): Promise<SessionTaskReceipt> {
    if (!authorized()) return { status: 'unauthorized' }
    const target = key(scope, operationId)
    if (!target) return { status: 'invalid' }
    try {
      const original = this.find(target)
      if (original?.scope !== target.scope) return { status: 'unknown' }
      if ((original.kind === 'role' ? 'role' : 'artifact') !== family) return { status: 'unknown' }
      if (expectedParentCreatedAt !== undefined && original.parentCreatedAt !== expectedParentCreatedAt &&
        original.phase !== 'not-accepted') return { status: 'unknown' }
      const local = receipt(original)
      if (local.status !== 'unknown' || original.phase !== 'pending' || original.parentCreatedAt === null) return local
      const messageId = original.witnessedMessageId && await this.readHostAcceptance?.(original, original.parentCreatedAt)
      if (!authorized()) return { status: 'unauthorized' }
      if (messageId && messageId === original.witnessedMessageId) {
        this.confirm(original, messageId)
        return receipt(this.find(target))
      }
      if (original.nativeStep === 1 && !messageId && this.nativeRoleInactive?.(original.parentSessionId)) {
        const fresh = this.find(target)
        if (fresh?.phase === 'pending' && fresh.nativeOffered === 0) return { status: 'not-accepted' }
      }
      return local
    } catch {
      return authorized() ? { status: 'unknown' } : { status: 'unauthorized' }
    }
  }

  /** Internal provenance lookup for an exact accepted artifact intent. No task starts from this path. */
  async repeat(scope: SessionTaskScope, family: SessionTaskFamily, operationId: string, requestDigest: string,
    authorized: () => boolean, expectedParentCreatedAt?: number): Promise<SessionTaskReceipt | undefined> {
    if (!authorized()) return { status: 'unauthorized' }
    const target = key(scope, operationId)
    if (!target) return { status: 'invalid' }
    const saved = this.find(target)
    if (!saved) return
    if (saved.scope !== target.scope || saved.requestDigest !== requestDigest) return { status: 'conflict' }
    return this.query(scope, family, operationId, authorized, expectedParentCreatedAt)
  }

  acceptedTask(scope: SessionTaskScope, family: SessionTaskFamily, operationId: string): AcceptedTask | undefined {
    const target = key(scope, operationId)
    if (!target) return
    const row = this.find(target)
    if (!row || row.scope !== target.scope || row.parentSessionId !== scope.parentSessionId
      || (row.kind === 'role' ? 'role' : 'artifact') !== family || row.parentCreatedAt === null
      || row.phase !== 'accepted' || row.admissionConfirmed !== 1 || row.messageId === null
      || row.messageId !== row.witnessedMessageId) return
    return { ...row, messageId: row.messageId, parentCreatedAt: row.parentCreatedAt }
  }

  /** Verify provenance for an exact accepted artifact intent. */
  acceptedArtifact(scope: SessionTaskScope, operationId: string, kind: 'artifact-create' | 'artifact-revise',
    inputDigest: string, promptDigest: string): (Extract<SessionTaskReceipt, { status: 'accepted' }> & { execution?: 'child' | 'parent' }) | undefined {
    const target = key(scope, operationId)
    if (!target || (kind !== 'artifact-create' && kind !== 'artifact-revise') ||
      ![inputDigest, promptDigest].every(value => /^[a-f0-9]{64}$/.test(value))) return
    const row = this.find(target)
    if (row?.scope !== target.scope || row.parentSessionId !== scope.parentSessionId || row.kind !== kind ||
      row.inputDigest !== taskDigest(JSON.stringify([kind, inputDigest, promptDigest])) || row.promptDigest !== promptDigest) return
    const result = receipt(row)
    return result.status === 'accepted' ? { ...result, execution: row.execution } : undefined
  }

  private find(key: TaskKey): TaskRecord | undefined {
    return this.db.prepare('SELECT * FROM task_receipt WHERE owner=? AND operationId=?')
      .get(key.owner, key.operationId) as unknown as TaskRecord | undefined
  }

  private reserve(target: TaskKey, parentSessionId: string, input: SessionTaskInput, canStart: boolean):
    SessionTaskReceipt | SessionTaskIntent {
    const promptDigest = taskDigest(input.text)
    const inputDigest = taskDigest(JSON.stringify([input.kind, input.inputDigest, promptDigest]))
    return writeTransaction(this.db, () => {
      const found = this.find(target)
      const execution = input.execution ?? 'child'
      if (found) return found.scope === target.scope && found.execution === execution && (input.requestDigest === undefined
        ? found.inputDigest === inputDigest : found.requestDigest === input.requestDigest)
        ? receipt(found) : { status: 'conflict' }
      if (!canStart) return { status: 'unavailable' }
      const busy = this.db.prepare(`SELECT 1 FROM task_receipt WHERE owner=? AND scope=?
        AND (nativeStep=0 OR ?=0)
        AND (phase IN ('pending', 'held') OR (phase='accepted' AND admissionConfirmed=0)) LIMIT 1`)
        .get(target.owner, target.scope, input.nativeStep ? 1 : 0) !== undefined
      if (busy && input.requestDigest === undefined) return { status: 'unknown' }
      if (Number(this.db.prepare('SELECT count(*) AS count FROM task_receipt').get()!.count) >= maxOperations) {
        return { status: 'unavailable' }
      }
      const intent = { ...target, parentSessionId, inputDigest, promptDigest, childId: randomUUID(), kind: input.kind, execution } as const
      this.db.prepare(`INSERT INTO task_receipt (owner, operationId, scope, parentSessionId, childId, kind, inputDigest, promptDigest, phase, requestDigest, execution, nativeStep, parentCreatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(intent.owner, intent.operationId, intent.scope, intent.parentSessionId,
          intent.childId, intent.kind, intent.inputDigest, intent.promptDigest, busy ? 'not-accepted' : 'pending',
          input.requestDigest ?? null, execution, input.nativeStep ? 1 : 0, input.parentCreatedAt ?? null)
      return busy ? { status: 'not-accepted' } : intent
    })
  }

  private confirm(intent: SessionTaskIntent, messageId: string): void {
    if (!safeId(messageId)) throw Error('task_receipt_message')
    const change = this.db.prepare(`UPDATE task_receipt SET phase='accepted', messageId=?, admissionConfirmed=1
      WHERE childId=? AND phase='pending' AND (execution='child' OR witnessedMessageId=?)`)
      .run(messageId, intent.childId, messageId)
    if (change.changes === 0) {
      const saved = this.find(intent)
      if (saved?.childId !== intent.childId || saved.phase !== 'accepted' || saved.admissionConfirmed !== 1
        || saved.messageId !== messageId) {
        throw Error('task_receipt_conflict')
      }
    }
  }

  private reject(intent: SessionTaskIntent): void {
    this.db.prepare("UPDATE task_receipt SET phase='not-accepted' WHERE childId=? AND phase='pending'").run(intent.childId)
  }
}
