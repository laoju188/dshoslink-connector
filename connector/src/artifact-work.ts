import { createHash } from 'node:crypto'
import { statfsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { artifactOriginForCommit, artifactOriginSourceDigest, parseArtifactOrigin, sameArtifactAnswer, type ArtifactOriginProof } from './artifact-origin.js'
import { decodeArtifactSource, maxArtifactSourceBytes, validatedArtifactSource, type VerifyArtifactFact } from './artifact-source.js'
import { ArtifactVolumeBudget, ArtifactVolumeFull, type ArtifactVolumeProfile } from './artifact-volume-budget.js'
import { openPrivateDatabase, readPrivateDatabase, writeTransaction } from './private-sqlite.js'
import { validTaskOperationId } from './session-task-receipts.js'

export interface ArtifactOperation {
  readonly ownerScope: string
  readonly operationId: string
  readonly artifactId: string
  readonly version: string
  readonly templateVersion: string
  readonly originalInputDigest: string
}

interface ManagedVolume { readonly budget: ArtifactVolumeBudget; readonly profile: ArtifactVolumeProfile }
interface WorkRow {
  ownerScope: string; operationId: string; artifactId: string; version: string; templateVersion: string
  originalInputDigest: string; bytesReserved: number; source: string | null; digest: string | null; origin: string | null
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const isDigest = (value: string) => /^[a-f0-9]{64}$/.test(value)
const id = (value: string) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(value)
const validOperation = (operation: ArtifactOperation) => isDigest(operation.ownerScope) && isDigest(operation.originalInputDigest)
  && validTaskOperationId(operation.operationId) && [operation.artifactId, operation.version, operation.templateVersion].every(id)

function matches(row: WorkRow, expected: ArtifactOperation): boolean {
  return row.artifactId === expected.artifactId && row.version === expected.version
    && row.templateVersion === expected.templateVersion && row.originalInputDigest === expected.originalInputDigest
}

/** The host owns one ledger per export volume. Sources and outstanding
 * reservations survive a restart. This module never publishes exported files. */
export class ArtifactWork {
  private constructor(readonly directory: string, private readonly db: DatabaseSync, private readonly quota: number,
    private readonly freeBytes: () => bigint, private readonly managed?: ManagedVolume) {}

  static async openReader(directory: string): Promise<ArtifactWork> {
    const db = await readPrivateDatabase(directory, 'artifact-work-v1.sqlite', 4)
    return new ArtifactWork(directory, db, 0, () => 0n)
  }

  static async open(directory: string, quota: number, freeBytes = () => {
    const volume = statfsSync(directory, { bigint: true })
    return volume.bavail * volume.bsize
  }): Promise<ArtifactWork> {
    if (ArtifactVolumeBudget.ownsProfilePath(directory)) throw Error('artifact_volume_binding_required')
    return this.openLedger(directory, quota, freeBytes)
  }

  static async openManaged(directory: string, quota: number, budget: ArtifactVolumeBudget, profileId: string): Promise<ArtifactWork> {
    const profile = await budget.enroll(directory, profileId, quota)
    return this.openLedger(profile.directory, quota, () => 0n, { budget, profile })
  }

  private static async openLedger(directory: string, quota: number, freeBytes: () => bigint, managed?: ManagedVolume): Promise<ArtifactWork> {
    if (!Number.isSafeInteger(quota) || quota < 1) throw Error('artifact_invalid_quota')
    const db = await openPrivateDatabase(directory, 'artifact-work-v1.sqlite', `
      CREATE TABLE artifact_work_config (id INTEGER PRIMARY KEY CHECK(id=1), quota INTEGER NOT NULL) STRICT;
      CREATE TABLE artifact_work (
        ownerScope TEXT NOT NULL, operationId TEXT NOT NULL, artifactId TEXT NOT NULL, version TEXT NOT NULL,
        templateVersion TEXT NOT NULL, originalInputDigest TEXT NOT NULL, bytesReserved INTEGER NOT NULL CHECK(bytesReserved>0),
        source TEXT, digest TEXT, PRIMARY KEY(ownerScope, operationId), UNIQUE(ownerScope, artifactId, version),
        CHECK((source IS NULL) = (digest IS NULL))
      ) STRICT;`, `
      CREATE TABLE artifact_export_reservation (
        ownerScope TEXT NOT NULL, attemptId TEXT NOT NULL, operationId TEXT NOT NULL, sourceDigest TEXT NOT NULL,
        bytesReserved INTEGER NOT NULL CHECK(bytesReserved>=0),
        PRIMARY KEY(ownerScope, attemptId), CHECK(attemptId<>operationId),
        FOREIGN KEY(ownerScope, operationId) REFERENCES artifact_work(ownerScope, operationId)
      ) STRICT;`, 'ALTER TABLE artifact_work_config ADD COLUMN volumeBinding TEXT;',
    'ALTER TABLE artifact_work ADD COLUMN origin TEXT CHECK(origin IS NULL OR source IS NOT NULL);')
    try {
      const bind = () => writeTransaction(db, () => {
        db.prepare('INSERT OR IGNORE INTO artifact_work_config (id,quota,volumeBinding) VALUES(1,?,?)')
          .run(quota, managed?.profile.token ?? null)
        const row = db.prepare('SELECT quota,volumeBinding FROM artifact_work_config WHERE id=1').get()
        if (row?.quota !== quota) throw Error('artifact_changed_quota')
        if (managed && row.volumeBinding === null) {
          const saved = db.prepare('UPDATE artifact_work_config SET volumeBinding=? WHERE id=1 AND volumeBinding IS NULL')
            .run(managed.profile.token)
          if (saved.changes !== 1) throw Error('artifact_volume_binding_unconfirmed')
        }
        if (db.prepare('SELECT volumeBinding FROM artifact_work_config WHERE id=1').get()?.volumeBinding
          !== (managed?.profile.token ?? null)) throw Error('artifact_volume_binding_required')
      })
      if (managed) {
        managed.budget.transaction(bind)
        managed.budget.attach(managed.profile, db)
      } else bind()
      return new ArtifactWork(resolve(directory), db, quota, freeBytes, managed)
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void { this.db.close() }

  reserve(operation: ArtifactOperation, bytes: number): 'reserved' | 'capacity' | 'conflict' | 'invalid' {
    if (!validOperation(operation) || !Number.isSafeInteger(bytes) || bytes < 1) return 'invalid'
    return this.storageTransaction(this.db, () => {
      const existing = this.find(operation)
      if (existing) return matches(existing, operation) && existing.bytesReserved === bytes ? 'reserved' : 'conflict'
      if (this.db.prepare('SELECT 1 FROM artifact_work WHERE ownerScope=? AND artifactId=? AND version=?')
        .get(operation.ownerScope, operation.artifactId, operation.version)
        || this.retryReservation(operation.ownerScope, operation.operationId)) return 'conflict'
      if (!this.hasCapacity(bytes)) return 'capacity'
      const saved = this.db.prepare(`INSERT INTO artifact_work
        (ownerScope, operationId, artifactId, version, templateVersion, originalInputDigest, bytesReserved)
        VALUES(?, ?, ?, ?, ?, ?, ?)`)
        .run(operation.ownerScope, operation.operationId, operation.artifactId, operation.version, operation.templateVersion,
          operation.originalInputDigest, bytes)
      const stored = this.find(operation)
      if (saved.changes !== 1 || !stored || !matches(stored, operation) || stored.bytesReserved !== bytes) {
        throw Error('artifact_reservation_unconfirmed')
      }
      return 'reserved'
    })
  }

  releaseEmptyReservation(operation: ArtifactOperation): void {
    if (!validOperation(operation)) return
    this.storageTransaction(this.db, () => {
      const row = this.find(operation)
      if (row && row.source === null && matches(row, operation)) {
        this.db.prepare('DELETE FROM artifact_work WHERE ownerScope=? AND operationId=? AND source IS NULL')
          .run(operation.ownerScope, operation.operationId)
      }
    })
  }

  commitSource(operation: ArtifactOperation, bytes: Uint8Array, verifyFact: VerifyArtifactFact, proof?: ArtifactOriginProof):
    'saved' | 'invalid' | 'conflict' | 'unreserved' | 'corrupt' | 'capacity' {
    if (!validOperation(operation)) return 'invalid'
    const source = validatedArtifactSource(bytes, verifyFact)
    if (!source) return 'invalid'
    const canonical = JSON.stringify(source)
    const size = Buffer.byteLength(canonical)
    if (size > maxArtifactSourceBytes) return 'invalid'
    const hash = digest(canonical)
    return this.storageTransaction(this.db, () => {
      const row = this.find(operation)
      if (!row) return 'unreserved'
      if (!matches(row, operation)) return 'conflict'
      const origin = proof === undefined ? null : artifactOriginForCommit(proof, operation, hash)
      if (origin === undefined) return 'invalid'
      if (proof?.origin.baseVersion) {
        const previous = this.findVersion(operation.ownerScope, operation.artifactId, proof.origin.baseVersion.version)
        const current = previous && this.readSource(previous)
        if (!current?.origin || current.digest !== proof.origin.baseVersion.sourceDigest ||
          !sameArtifactAnswer(current.origin, proof.origin)) return 'conflict'
      }
      const requiredBytes = size + (origin === null ? 0 : Buffer.byteLength(origin))
      if (row.source !== null || row.digest !== null) {
        if (row.source === null || row.digest !== digest(row.source)) return 'corrupt'
        if (row.source !== canonical || row.origin !== origin) return 'conflict'
        return requiredBytes <= row.bytesReserved ? 'saved' : 'unreserved'
      }
      if (requiredBytes > row.bytesReserved) return 'unreserved'
      if (this.managed && !this.hasCapacity(0)) return 'capacity'
      if (proof !== undefined && artifactOriginForCommit(proof, operation, hash) !== origin) return 'invalid'
      this.db.prepare('UPDATE artifact_work SET source=?, digest=?, origin=? WHERE ownerScope=? AND operationId=?')
        .run(canonical, hash, origin, operation.ownerScope, operation.operationId)
      const stored = this.find(operation)
      if (stored?.source !== canonical || stored.digest !== hash || stored.origin !== origin) throw Error('artifact_source_write_unconfirmed')
      return 'saved'
    })
  }

  readSource(operation: ArtifactOperation) {
    if (!validOperation(operation)) return
    const row = this.find(operation)
    if (row?.source == null || !matches(row, operation) || row.digest !== digest(row.source)) return
    const source = decodeArtifactSource(Buffer.from(row.source))
    const origin = row.origin === null ? undefined : parseArtifactOrigin(row.origin)
    const expected = origin && artifactOriginSourceDigest(origin)
    if (source && (row.origin === null || origin !== undefined) && (expected === undefined || expected === row.digest)) {
      return { source, digest: row.digest, templateVersion: row.templateVersion, bytesReserved: row.bytesReserved,
        ...(origin === undefined ? {} : { origin }) }
    }
  }

  findVersion(ownerScope: string, artifactId: string, version: string): ArtifactOperation | undefined {
    if (!isDigest(ownerScope) || !id(artifactId) || !id(version)) return
    const row = this.db.prepare(`SELECT ownerScope, operationId, artifactId, version, templateVersion, originalInputDigest
      FROM artifact_work WHERE ownerScope=? AND artifactId=? AND version=?`)
      .get(ownerScope, artifactId, version) as unknown as ArtifactOperation | undefined
    return row && validOperation(row) ? row : undefined
  }

  findOperation(ownerScope: string, operationId: string): ArtifactOperation | undefined {
    if (!isDigest(ownerScope) || !validTaskOperationId(operationId)) return
    const row = this.find({ ownerScope, operationId })
    return row && validOperation(row) ? row : undefined
  }

  versionCandidates(ownerScope: string, cursor: string, limit: number): readonly ArtifactOperation[] {
    const rows = this.db.prepare(`SELECT ownerScope, operationId, artifactId, version, templateVersion, originalInputDigest
      FROM artifact_work WHERE ownerScope=? AND operationId>? AND origin IS NOT NULL ORDER BY operationId LIMIT ?`)
      .all(ownerScope, cursor, limit) as unknown as ArtifactOperation[]
    if (!rows.every(validOperation)) throw Error('artifact_catalog_row')
    return rows
  }

  claimRetryId(operation: ArtifactOperation, attemptId: string, sourceDigest: string): 'claimed' | 'conflict' | 'damaged' | 'capacity' {
    if (!validTaskOperationId(attemptId) || attemptId === operation.operationId || !isDigest(sourceDigest)) return 'damaged'
    return this.storageTransaction(this.db, () => {
      const source = this.readSource(operation)
      if (!source || source.digest !== sourceDigest) return 'damaged'
      if (this.find({ ...operation, operationId: attemptId })) return 'conflict'
      const { ownerScope, operationId } = operation
      const previous = this.retryReservation(ownerScope, attemptId)
      if (previous) return previous.operationId === operationId && previous.sourceDigest === sourceDigest ? 'claimed' : 'conflict'
      if (this.managed && !this.hasCapacity(0)) return 'capacity'
      const saved = this.db.prepare('INSERT INTO artifact_export_reservation VALUES(?, ?, ?, ?, 0)')
        .run(ownerScope, attemptId, operationId, sourceDigest)
      const claim = this.retryReservation(ownerScope, attemptId)
      if (saved.changes !== 1 || claim?.operationId !== operationId || claim.sourceDigest !== sourceDigest
        || claim.bytesReserved !== 0) throw Error('artifact_retry_id_unconfirmed')
      return 'claimed'
    })
  }

  reserveRetry(operation: ArtifactOperation, attemptId: string, sourceDigest: string): number | 'capacity' | 'damaged' {
    return this.storageTransaction(this.db, () => {
      const source = this.readSource(operation)
      const { ownerScope, operationId } = operation
      const claim = this.retryReservation(ownerScope, attemptId)
      if (!source || source.digest !== sourceDigest || claim?.operationId !== operationId
        || claim.sourceDigest !== sourceDigest) return 'damaged'
      const bytes = source.bytesReserved
      if (claim.bytesReserved === bytes) return bytes
      if (claim.bytesReserved !== 0) return 'damaged'
      if (!this.hasCapacity(bytes)) return 'capacity'
      const saved = this.db.prepare(`UPDATE artifact_export_reservation SET bytesReserved=?
        WHERE ownerScope=? AND attemptId=? AND operationId=? AND sourceDigest=? AND bytesReserved=0`)
        .run(bytes, ownerScope, attemptId, operationId, sourceDigest)
      const stored = this.retryReservation(ownerScope, attemptId)
      if (saved.changes !== 1 || stored?.operationId !== operationId || stored.sourceDigest !== sourceDigest
        || stored.bytesReserved !== bytes) throw Error('artifact_reservation_unconfirmed')
      return bytes
    })
  }

  private hasCapacity(bytes: number): boolean {
    if (this.managed) return this.managed.budget.canReserve(this.managed.profile, bytes)
    const outstanding = Number(this.db.prepare(`SELECT
      (SELECT coalesce(sum(bytesReserved), 0) FROM artifact_work)
      + (SELECT coalesce(sum(bytesReserved), 0) FROM artifact_export_reservation) AS bytes`).get()!.bytes)
    return bytes <= this.quota - outstanding && BigInt(bytes) + BigInt(outstanding) <= this.freeBytes()
  }

  storageTransaction<T>(db: DatabaseSync, work: () => T): T {
    const local = () => {
      this.assertBinding()
      if (this.managed && db !== this.db && !this.hasCapacity(0)) throw new ArtifactVolumeFull('artifact_volume_capacity')
      return writeTransaction(db, work)
    }
    return this.managed ? this.managed.budget.transaction(local) : local()
  }

  limitPublicationDatabase(db: DatabaseSync): void {
    this.managed?.budget.limitDatabase(db)
  }

  beginExport(directory: string, authorized: () => boolean): void {
    this.assertBinding()
    if (this.managed) this.managed.budget.beginWriter(this.managed.profile, directory, authorized)
  }

  async createExportDirectory(path: string, recursive: boolean, authorized: () => boolean): Promise<void> {
    this.assertBinding()
    if (this.managed) this.managed.budget.mkdir(this.managed.profile, path, recursive, authorized)
    else await mkdir(path, { recursive, mode: 0o700 })
  }

  writeManagedExport(directory: string, name: string, bytes: Buffer, authorized: () => boolean): boolean {
    this.assertBinding()
    if (!this.managed) return false
    this.managed.budget.write(this.managed.profile, directory, name, bytes, authorized)
    return true
  }

  private assertBinding() {
    if ((!this.managed && ArtifactVolumeBudget.ownsProfilePath(this.directory))
      || this.db.prepare('SELECT volumeBinding FROM artifact_work_config WHERE id=1').get()?.volumeBinding
      !== (this.managed?.profile.token ?? null)) throw Error('artifact_volume_binding_required')
  }

  private retryReservation(ownerScope: string, attemptId: string) {
    return this.db.prepare('SELECT operationId, sourceDigest, bytesReserved FROM artifact_export_reservation WHERE ownerScope=? AND attemptId=?')
      .get(ownerScope, attemptId)
  }

  private find(operation: Pick<ArtifactOperation, 'ownerScope' | 'operationId'>): WorkRow | undefined {
    return this.db.prepare('SELECT * FROM artifact_work WHERE ownerScope=? AND operationId=?')
      .get(operation.ownerScope, operation.operationId) as unknown as WorkRow | undefined
  }
}
