import { createHash } from 'node:crypto'
import { lstat, open, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactOrigin } from './artifact-origin.js'
import {
  ARTIFACT_CATALOG_PAGE_SIZE, ARTIFACT_READ_CHUNK_BYTES, ARTIFACT_READ_PAGE_MAX_BYTES,
  type ArtifactIndexedRead, type ArtifactObjectRead, type ArtifactReadTarget,
} from './artifact-read-contract.js'
import { ArtifactLayoutError, artifactPage, artifactTemplateVersion, renderArtifactPages, supportedArtifactTemplate,
  validateArtifactPage } from './artifact-render.js'
import { artifactPageBlocks, artifactSummaryRowCount } from './artifact-summary.js'
import { isArtifactSessionLease, type ArtifactSessionLease } from './artifact-session-authority.js'
import { ArtifactVolumeFull, artifactRetryKey, artifactVersionKey as versionKey, artifactVersionsDirectory } from './artifact-volume-budget.js'
import type { ArtifactOperation, ArtifactWork } from './artifact-work.js'
import { registrationPath } from './dsh-registration-storage.js'
import { openPrivateDatabase, readPrivateDatabase } from './private-sqlite.js'
import { validTaskOperationId } from './session-task-receipts.js'

interface ArtifactPageReceipt { readonly bytes: number; readonly sha256: string; readonly rowCount?: number }
interface ArtifactManifest {
  readonly artifactId: string
  readonly version: string
  readonly templateVersion: string
  readonly operationId: string
  readonly attemptId?: string
  readonly sourceDigest: string
  readonly pages: readonly ArtifactPageReceipt[]
  readonly origin?: ArtifactOrigin
}
type StopReason = 'layout_failure' | 'revoked'
interface ExportRow {
  versionKey: string; sourceDigest: string; manifestHash: string | null; capacityFailure: 0 | 1; stopReason: StopReason | null
}
export interface ArtifactRetryRequest {
  readonly operation: ArtifactOperation
  readonly attemptId: string
  readonly sourceDigest: string
}

export interface ArtifactPublishedReference extends ArtifactReadTarget {
  readonly sourceDigest: string
  readonly manifestDigest: string
  readonly origin: ArtifactOrigin
}
type ConfirmOrigin = (origin: ArtifactOrigin | undefined) => Promise<boolean>
type ExportStop = StopReason | 'capacity' | 'damaged'
interface RetryRow {
  attemptId: string; operationId: string; sourceDigest: string; requestDigest: string
  kind: 'render' | 'read' | 'busy'
  readAttemptId: string | null; manifestHash: string | null; stopReason: ExportStop | null
}
type RetryAdmission = { row: RetryRow; renderSource?: SavedSource } | 'unavailable' | 'damaged' | 'conflict' | 'capacity'
type Publication = { readonly status: 'ready'; readonly manifest: ArtifactManifest }
  | { readonly status: 'unavailable' | 'unauthorized' | 'busy' | 'unknown' | 'conflict' | 'invalid' | ExportStop }

class ArtifactPublishStopped extends Error {
  constructor(readonly reason: 'capacity' | 'revoked' | 'damaged') { super(reason) }
}

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const retryPath = (root: string, attemptId: string) => join(root, 'retries', artifactRetryKey(attemptId))
const completedStop = (row: ExportRow) => row.capacityFailure === 1 || row.stopReason !== null
const exportStop = (row: ExportRow | RetryRow): ExportStop | null =>
  'capacityFailure' in row && row.capacityFailure === 1 ? 'capacity' : row.stopReason
const pageName = (index: number) => `page-${index + 1}.png`
const manifestLimit = 8192
type SavedSource = NonNullable<ReturnType<ArtifactWork['readSource']>>

function sameSource(current: SavedSource | undefined, original: SavedSource): boolean {
  return current?.digest === original.digest && JSON.stringify(current.origin) === JSON.stringify(original.origin)
}

function retryDigest(op: ArtifactOperation, attemptId: string, sourceDigest: string): string | undefined {
  if (!validTaskOperationId(op.operationId) || !validTaskOperationId(attemptId)
    || attemptId === op.operationId || !/^[a-f0-9]{64}$/.test(sourceDigest)) return
  return hash(JSON.stringify([op.operationId, op.artifactId, op.version, op.templateVersion, op.originalInputDigest, sourceDigest]))
}

async function statIfPresent(path: string) {
  try { return await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

async function writeNew(path: string, bytes: Buffer) {
  const file = await open(path, 'wx', 0o600)
  try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
}

async function readBounded(path: string, limit: number, authorized?: () => boolean) {
  if (authorized && !authorized()) throw Error('artifact_read_revoked')
  const preceding = await lstat(path, { bigint: true })
  if (!preceding.isFile() || preceding.nlink !== 1n || preceding.size < 1n || preceding.size > BigInt(limit)) throw Error('artifact_file_bounds')
  const file = await open(path, 'r')
  try {
    const found = await file.stat({ bigint: true })
    if (!found.isFile() || found.nlink !== 1n || found.dev !== preceding.dev || found.ino !== preceding.ino || found.size !== preceding.size) {
      throw Error('artifact_file_changed')
    }
    const bytes = Buffer.alloc(Number(found.size))
    for (let offset = 0; offset < bytes.length;) {
      if (authorized && !authorized()) throw Error('artifact_read_revoked')
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw Error('artifact_file_changed')
      offset += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (after.size !== found.size || after.nlink !== 1n || after.mtimeNs !== found.mtimeNs || after.ctimeNs !== found.ctimeNs) {
      throw Error('artifact_file_changed')
    }
    if (authorized) {
      const current = await lstat(path, { bigint: true })
      if (!authorized() || !current.isFile() || current.nlink !== 1n || current.dev !== found.dev
        || current.ino !== found.ino || current.size !== found.size) throw Error('artifact_file_changed')
    }
    return bytes
  } finally { await file.close() }
}

async function pinReadDirectory(path: string): Promise<() => Promise<void>> {
  await registrationPath(path)
  const before = await lstat(path, { bigint: true })
  if (!before.isDirectory() || before.ino === 0n) throw Error('artifact_directory_changed')
  return async () => {
    await registrationPath(path)
    const after = await lstat(path, { bigint: true })
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs) {
      throw Error('artifact_directory_changed')
    }
  }
}

function parseManifest(bytes: Buffer, op: ArtifactOperation, original: SavedSource, attemptId: string | undefined): ArtifactManifest {
  const text = bytes.toString('utf8')
  const value = JSON.parse(text)
  if (!value || JSON.stringify(value) !== text || !Buffer.from(text).equals(bytes)
    || Object.keys(value).length !== 6 + Number(attemptId !== undefined) + Number(original.origin !== undefined)
    || value.attemptId !== attemptId || JSON.stringify(value.origin) !== JSON.stringify(original.origin)
    || value.artifactId !== op.artifactId || value.version !== op.version || value.templateVersion !== op.templateVersion
    || value.operationId !== op.operationId || value.sourceDigest !== original.digest
    || !Array.isArray(value.pages) || value.pages.length < 1 || value.pages.length > artifactPage.maxPages) {
    throw Error('artifact_manifest_invalid')
  }
  const mapped = value.pages[0] != null && Object.hasOwn(value.pages[0], 'rowCount')
  const expectedRows = mapped ? artifactSummaryRowCount(original.source, op.templateVersion === artifactTemplateVersion) : 0
  let rows = 0
  for (const page of value.pages) {
    if (!page || Object.keys(page).length !== (mapped ? 3 : 2) ||
      !Number.isSafeInteger(page.bytes) || page.bytes < 1 || page.bytes > artifactPage.maxBytes
      || typeof page.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(page.sha256)) throw Error('artifact_manifest_page')
    if (mapped) {
      if (!Number.isSafeInteger(page.rowCount) || page.rowCount < 1 || page.rowCount > expectedRows) {
        throw Error('artifact_manifest_rows')
      }
      rows += page.rowCount
    }
  }
  if (rows !== expectedRows) throw Error('artifact_manifest_rows')
  return value
}

/** A version is visible only after all files and the manifest are flushed and
 * an exclusive directory marker exists. The index is recoverable from that marker. */
export class ArtifactPublication {
  private constructor(private readonly work: ArtifactWork, private readonly directory: string,
    private readonly db: DatabaseSync, private readonly fontfile: string) {}

  static async openReader(work: ArtifactWork): Promise<Pick<ArtifactPublication, 'readIndexed' | 'readCatalog' | 'readPublishedReference' | 'close'>> {
    const directory = join(work.directory, artifactVersionsDirectory)
    await registrationPath(directory)
    if (!(await lstat(directory)).isDirectory()) throw Error('artifact_publish_directory')
    const db = await readPrivateDatabase(work.directory, 'artifact-publication-v1.sqlite', 4)
    return new ArtifactPublication(work, directory, db, '')
  }

  static async open(work: ArtifactWork, fontfile: string): Promise<ArtifactPublication> {
    const directory = join(work.directory, artifactVersionsDirectory)
    if (!await statIfPresent(directory)) await work.createExportDirectory(directory, true, () => true)
    await registrationPath(directory)
    if (!(await lstat(directory)).isDirectory()) throw Error('artifact_publish_directory')
    const db = await openPrivateDatabase(work.directory, 'artifact-publication-v1.sqlite', `
      CREATE TABLE artifact_publication (ownerScope TEXT NOT NULL, operationId TEXT NOT NULL, versionKey TEXT NOT NULL UNIQUE,
        sourceDigest TEXT NOT NULL, manifestHash TEXT, PRIMARY KEY(ownerScope, operationId)) STRICT;`, `
      ALTER TABLE artifact_publication ADD COLUMN capacityFailure INTEGER NOT NULL DEFAULT 0
        CHECK(capacityFailure IN (0, 1) AND (capacityFailure = 0 OR manifestHash IS NULL));`, `
      ALTER TABLE artifact_publication ADD COLUMN stopReason TEXT
        CHECK(stopReason IS NULL OR (stopReason IN ('layout_failure', 'revoked') AND manifestHash IS NULL AND capacityFailure=0));`, `
      CREATE TABLE artifact_export_retry (
        ownerScope TEXT NOT NULL, attemptId TEXT NOT NULL, operationId TEXT NOT NULL, sourceDigest TEXT NOT NULL,
        requestDigest TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('render', 'read', 'busy')),
        readAttemptId TEXT, manifestHash TEXT, stopReason TEXT CHECK(stopReason IN ('layout_failure', 'revoked', 'capacity', 'damaged')),
        PRIMARY KEY(ownerScope, attemptId), CHECK(attemptId<>operationId),
        CHECK(readAttemptId IS NULL OR kind='read'),
        CHECK(kind='render' OR (manifestHash IS NULL AND stopReason IS NULL)),
        CHECK(manifestHash IS NULL OR stopReason IS NULL),
        FOREIGN KEY(ownerScope, operationId) REFERENCES artifact_publication(ownerScope, operationId),
        FOREIGN KEY(ownerScope, readAttemptId) REFERENCES artifact_export_retry(ownerScope, attemptId)
      ) STRICT;
      CREATE UNIQUE INDEX artifact_retry_winner ON artifact_export_retry(ownerScope, operationId)
        WHERE kind='render' AND stopReason IS NULL;`)
    try {
      work.limitPublicationDatabase(db)
      return new ArtifactPublication(work, directory, db, fontfile)
    } catch (error) { db.close(); throw error }
  }

  close(): void { this.db.close() }

  async publish(op: ArtifactOperation, authorized: () => boolean): Promise<Publication> {
    op = { ...op }
    if (!authorized()) return { status: 'unauthorized' }
    if (this.find(op)) return this.recover(op, authorized)
    const original = this.work.readSource(op)
    if (!original || !supportedArtifactTemplate(original.templateVersion)) return { status: 'unavailable' }
    const baseVersion = original.origin?.baseVersion
    if (baseVersion) {
      const base = this.work.findVersion(op.ownerScope, op.artifactId, baseVersion.version)
      const published = base && this.find(base)
      if (!base || !published || published.sourceDigest !== baseVersion.sourceDigest) return { status: 'unavailable' }
      const prior = await this.readExport(base, published, authorized, completedStop(published) ? this.currentRetry(base) : undefined)
      if (prior.status !== 'ready') return prior
      if (!authorized()) return { status: 'unauthorized' }
    }
    const key = versionKey(op)
    let claim: 'existing' | 'conflict' | 'busy' | 'claimed'
    try {
      claim = this.work.storageTransaction(this.db, () => {
        if (this.find(op)) return 'existing'
        if (this.findRetry(op.ownerScope, op.operationId)) return 'conflict'
        if (this.writerBusy()) return 'busy'
        const saved = this.db.prepare('INSERT INTO artifact_publication (ownerScope, operationId, versionKey, sourceDigest) VALUES(?, ?, ?, ?)')
          .run(op.ownerScope, op.operationId, key, original.digest)
        if (saved.changes !== 1 || this.find(op)?.sourceDigest !== original.digest) throw Error('artifact_publish_claim_unconfirmed')
        return 'claimed'
      })
    } catch (error) {
      if (error instanceof ArtifactVolumeFull) return { status: 'capacity' }
      return { status: 'unknown' }
    }
    if (claim === 'existing') return this.recover(op, authorized)
    if (claim !== 'claimed') return { status: claim }
    return this.render(op, key, original, authorized)
  }

  async retryExport(request: ArtifactRetryRequest, authorized: () => boolean): Promise<Publication> {
    if (!authorized()) return { status: 'unauthorized' }
    const { attemptId, sourceDigest } = request
    const op = { ...request.operation }
    const digest = retryDigest(op, attemptId, sourceDigest)
    if (!digest) return { status: 'invalid' }
    const previous = this.findRetry(op.ownerScope, attemptId)
    if (previous) return this.readRetry(op, previous, digest, authorized)
    const original = this.work.readSource(op)
    const key = versionKey(op)
    let receipt: RetryAdmission
    try {
      receipt = this.work.storageTransaction(this.db, (): RetryAdmission => {
        const existing = this.findRetry(op.ownerScope, attemptId)
        if (existing) return { row: existing }
        const row = this.find(op)
        if (!row) return 'unavailable'
        if (!original || row.sourceDigest !== original.digest || row.versionKey !== key
          || !supportedArtifactTemplate(original.templateVersion)) return 'damaged'
        if (sourceDigest !== original.digest || this.find({ ...op, operationId: attemptId })) return 'conflict'

        const current = this.currentRetry(op)
        const kind = current || !completedStop(row) ? 'read' : this.writerBusy() ? 'busy' : 'render'
        const readAttemptId = current?.attemptId ?? null
        // Original operations and retry requests share the scoped ID in the work ledger.
        // Keep the ID if the publication receipt cannot be confirmed.
        const claim = this.work.claimRetryId(op, attemptId, sourceDigest)
        if (claim !== 'claimed') return claim
        const result = this.db.prepare(`INSERT INTO artifact_export_retry
          (ownerScope, attemptId, operationId, sourceDigest, requestDigest, kind, readAttemptId)
          VALUES(?, ?, ?, ?, ?, ?, ?)`)
          .run(op.ownerScope, attemptId, op.operationId, sourceDigest, digest, kind, readAttemptId)
        const stored = this.findRetry(op.ownerScope, attemptId)
        if (result.changes !== 1 || stored?.operationId !== op.operationId || stored.sourceDigest !== sourceDigest
          || stored.requestDigest !== digest || stored.kind !== kind || stored.readAttemptId !== readAttemptId
          || stored.manifestHash !== null || stored.stopReason !== null) throw Error('artifact_retry_claim_unconfirmed')
        return { row: stored, renderSource: kind === 'render' ? original : undefined }
      })
    } catch (error) { return { status: error instanceof ArtifactVolumeFull ? 'capacity' : 'unknown' } }
    if (typeof receipt === 'string') return { status: receipt }
    if (!receipt.renderSource) return this.readRetry(op, receipt.row, digest, authorized)
    return this.render(op, key, receipt.renderSource, authorized, receipt.row)
  }

  async recoverRetry(request: ArtifactRetryRequest, authorized: () => boolean): Promise<Publication> {
    if (!authorized()) return { status: 'unauthorized' }
    const { attemptId, sourceDigest } = request
    const op = { ...request.operation }
    const digest = retryDigest(op, attemptId, sourceDigest)
    if (!digest) return { status: 'invalid' }
    const row = this.findRetry(op.ownerScope, attemptId)
    return row ? this.readRetry(op, row, digest, authorized) : { status: 'unavailable' }
  }

  private async render(op: ArtifactOperation, key: string, original: SavedSource, authorized: () => boolean,
    attempt?: RetryRow): Promise<Publication> {
    const requireAccess = () => {
      if (!authorized()) throw new ArtifactPublishStopped('revoked')
      return true
    }
    const root = join(this.directory, key)
    const destination = attempt ? retryPath(root, attempt.attemptId) : root
    let commitStarted = false
    try {
      requireAccess()
      await registrationPath(this.directory)
      requireAccess()
      let budget = original.bytesReserved
      if (attempt) {
        const reservation = this.work.reserveRetry(op, attempt.attemptId, attempt.sourceDigest)
        if (typeof reservation !== 'number') throw new ArtifactPublishStopped(reservation)
        budget = reservation
      }
      this.work.beginExport(destination, requireAccess)
      if (attempt) {
        await this.work.createExportDirectory(root, true, requireAccess)
        await registrationPath(root)
        if (await statIfPresent(join(root, 'committed'))) return { status: 'damaged' }
        const parent = join(root, 'retries')
        requireAccess()
        await this.work.createExportDirectory(parent, true, requireAccess)
        await registrationPath(parent)
      }
      requireAccess()
      await this.work.createExportDirectory(destination, false, requireAccess)
      const block = (await statfs(destination, { bigint: true })).bsize
      if (block <= 0n) throw new ArtifactPublishStopped('capacity')
      const allocate = (bytes: number) => (BigInt(bytes) + block - 1n) / block * block
      const source = Buffer.from(JSON.stringify(original.source))
      let reserved = BigInt(budget) - allocate(source.byteLength) - block * 8n
      const write = async (name: string, bytes: Buffer) => {
        await registrationPath(destination)
        if (this.work.writeManagedExport(destination, name, bytes, requireAccess)) return
        const volume = await statfs(destination, { bigint: true })
        const cost = allocate(bytes.byteLength)
        if (cost > reserved || cost > volume.bavail * volume.bsize) throw new ArtifactPublishStopped('capacity')
        requireAccess()
        await writeNew(join(destination, name), bytes)
        reserved -= cost
      }
      await write('source.json', source)
      const pages: ArtifactPageReceipt[] = []
      for await (const { png, rowCount } of renderArtifactPages(original.source, this.fontfile, original.templateVersion)) {
        await validateArtifactPage(png)
        await write(pageName(pages.length), png)
        pages.push({ bytes: png.byteLength, sha256: hash(png), rowCount })
      }
      const manifest: ArtifactManifest = { artifactId: op.artifactId, version: op.version, templateVersion: op.templateVersion,
        operationId: op.operationId, ...(attempt ? { attemptId: attempt.attemptId } : {}), sourceDigest: original.digest, pages,
        ...(original.origin === undefined ? {} : { origin: original.origin }) }
      await write('manifest.json', Buffer.from(JSON.stringify(manifest)))
      await registrationPath(destination)
      requireAccess()
      if (!sameSource(this.work.readSource(op), original)) {
        if (attempt) throw new ArtifactPublishStopped('damaged')
        return { status: 'damaged' }
      }
      commitStarted = true
      await this.work.createExportDirectory(join(root, 'committed'), false, requireAccess)
      return await this.recover(op, authorized)
    } catch (error) {
      const reason = error instanceof ArtifactPublishStopped ? error.reason
        : error instanceof ArtifactLayoutError ? 'layout_failure' : error instanceof ArtifactVolumeFull ? 'capacity' : undefined
      const recorded = !commitStarted && reason !== undefined && (attempt
        ? this.recordRetryStop(op, attempt, reason)
        : reason !== 'damaged' && this.recordStop(op, key, original.digest, reason))
      if (reason === 'revoked' || !authorized()) return { status: 'unauthorized' }
      return { status: recorded ? reason : 'unknown' }
    }
  }

  async recover(op: ArtifactOperation, authorized: () => boolean): Promise<Publication> {
    op = { ...op }
    if (!authorized()) return { status: 'unauthorized' }
    const row = this.find(op)
    if (!row) return { status: 'unavailable' }
    return this.readExport(op, row, authorized, completedStop(row) ? this.currentRetry(op) : undefined)
  }

  /** A card can be derived only from a committed version with verified origin and a current read lease. */
  async readPublishedReference(lease: ArtifactSessionLease, target: ArtifactReadTarget,
    confirmOrigin?: ConfirmOrigin): Promise<ArtifactPublishedReference | undefined> {
    if (!isArtifactSessionLease(lease) || lease.workspaceId !== target.workspaceId || lease.sessionId !== target.sessionId) return
    const current = () => {
      try { lease.assertCurrent(); return true } catch { return false }
    }
    const result = await this.readIndexed(lease.ownerScope, { ...target, action: 'manifest' }, current, confirmOrigin)
    if (result.status !== 'ready' || result.origin?.workspaceId !== lease.workspaceId ||
      result.origin.sessionId !== lease.sessionId || result.origin.sessionCreatedAt !== lease.sessionCreatedAt || !current()) return
    return { workspaceId: lease.workspaceId, sessionId: lease.sessionId, artifactId: result.manifest.artifactId,
      version: result.manifest.version, manifestDigest: result.manifest.manifestDigest, sourceDigest: result.manifest.sourceDigest,
      origin: result.origin }
  }

  async readCatalog(lease: ArtifactSessionLease, cursor: string, confirmOrigin: ConfirmOrigin) {
    if (!isArtifactSessionLease(lease)) throw Error('artifact_catalog_authorization')
    lease.assertCurrent()
    const rows = this.work.versionCandidates(lease.ownerScope, cursor, ARTIFACT_CATALOG_PAGE_SIZE + 1)
    const entries: ArtifactPublishedReference[] = []
    for (const op of rows.slice(0, ARTIFACT_CATALOG_PAGE_SIZE)) {
      const reference = await this.readPublishedReference(lease, { workspaceId: lease.workspaceId,
        sessionId: lease.sessionId, artifactId: op.artifactId, version: op.version }, confirmOrigin)
      lease.assertCurrent()
      if (reference) entries.push(reference)
    }
    const nextCursor = rows.length > ARTIFACT_CATALOG_PAGE_SIZE ? rows[ARTIFACT_CATALOG_PAGE_SIZE - 1]!.operationId : ''
    return { entries, nextCursor }
  }

  /** A network read only dereferences a verified index. Filesystem and index recovery stay in recover(). */
  async readIndexed(ownerScope: string, request: ArtifactObjectRead, authorized: () => boolean,
    confirmOrigin?: ConfirmOrigin): Promise<ArtifactIndexedRead> {
    if (!authorized()) return { status: 'unauthorized' }
    const op = this.work.findVersion(ownerScope, request.artifactId, request.version)
    const row = op && this.find(op)
    if (!op || !row) return { status: 'unavailable' }
    const attempt = completedStop(row) ? this.currentRetry(op) : undefined
    const selected = attempt ?? row
    if (!selected.manifestHash || exportStop(selected) !== null) return { status: 'unavailable' }
    const receipt = selected.manifestHash
    if (!confirmOrigin && request.action !== 'manifest' && request.manifestDigest !== receipt) return { status: 'stale' }
    const original = this.work.readSource(op)
    if (!original || row.sourceDigest !== original.digest || row.versionKey !== versionKey(op)
      || (attempt && attempt.sourceDigest !== row.sourceDigest)) return { status: 'damaged' }
    if (confirmOrigin) {
      if (!await confirmOrigin(original.origin)) return { status: 'unavailable' }
      if (!authorized()) return { status: 'unauthorized' }
      if (request.action !== 'manifest' && request.manifestDigest !== receipt) return { status: 'stale' }
    }
    const root = join(this.directory, row.versionKey)
    const body = attempt ? retryPath(root, attempt.attemptId) : root
    try {
      const pinRoot = await pinReadDirectory(root)
      const pinMarker = await pinReadDirectory(join(root, 'committed'))
      const pinBody = body === root ? undefined : await pinReadDirectory(body)
      const metadata = await readBounded(join(body, 'manifest.json'), manifestLimit, authorized)
      if (hash(metadata) !== receipt) return { status: 'damaged' }
      const manifest = parseManifest(metadata, op, original, attempt?.attemptId)
      const source = await readBounded(join(body, 'source.json'), 64 * 1024, authorized)
      if (hash(source) !== row.sourceDigest || !source.equals(Buffer.from(JSON.stringify(original.source)))) return { status: 'damaged' }
      const pages = manifest.pages.map((page, index) => ({ page: index + 1, bytes: page.bytes, sha256: page.sha256,
        width: artifactPage.width, height: artifactPage.height }))
      const readPage = async (index: number) => {
        const page = pages[index]!
        if (page.bytes > ARTIFACT_READ_PAGE_MAX_BYTES) throw Error('artifact_page_too_large')
        const data = await readBounded(join(body, pageName(index)), page.bytes, authorized)
        if (data.byteLength !== page.bytes || hash(data) !== page.sha256) throw Error('artifact_page_changed')
        return data
      }
      let segment: Buffer | undefined
      let pageBlocks: ReturnType<typeof artifactPageBlocks> | undefined
      if (request.action === 'manifest') {
        for (let index = 0; index < pages.length; index++) await readPage(index)
      } else if (request.action === 'page') {
        const { page, offset, totalBytes, pageDigest } = request
        const expected = pages[page - 1]
        if (!expected || !Number.isSafeInteger(offset) || offset < 0 || offset >= expected.bytes
          || offset % ARTIFACT_READ_CHUNK_BYTES !== 0) return { status: 'out_of_range' }
        if (expected.bytes !== totalBytes || expected.sha256 !== pageDigest) return { status: 'stale' }
        const data = await readPage(page - 1)
        segment = Buffer.from(data.subarray(offset, offset + ARTIFACT_READ_CHUNK_BYTES))
      } else if (request.action === 'page_summary') {
        const index = request.page - 1
        const expected = manifest.pages[index]
        if (!expected) return { status: 'out_of_range' }
        if (expected.sha256 !== request.pageDigest) return { status: 'stale' }
        if (expected.rowCount === undefined) return { status: 'unavailable' }
        await readPage(index)
        const start = manifest.pages.slice(0, index).reduce((sum, page) => sum + page.rowCount!, 0)
        pageBlocks = artifactPageBlocks(original.source, start, expected.rowCount, op.templateVersion === artifactTemplateVersion)
      }
      await pinRoot()
      await pinMarker()
      await pinBody?.()
      if (!authorized()) return { status: 'unauthorized' }
      const current = attempt ? this.findRetry(op.ownerScope, attempt.attemptId) : this.find(op)
      if (!current || current.manifestHash !== receipt || current.sourceDigest !== row.sourceDigest
        || exportStop(current) !== null || !sameSource(this.work.readSource(op), original)) return { status: 'damaged' }
      return { status: 'ready', source: original.source, manifest: { artifactId: op.artifactId, version: op.version,
        templateVersion: op.templateVersion, sourceDigest: row.sourceDigest, manifestDigest: receipt, pages },
      ...(manifest.origin === undefined ? {} : { origin: manifest.origin }), segment,
      ...(pageBlocks === undefined ? {} : { pageBlocks }) }
    } catch { return { status: authorized() ? 'damaged' : 'unauthorized' } }
  }

  private async readRetry(op: ArtifactOperation, receipt: RetryRow, digest: string, authorized: () => boolean): Promise<Publication> {
    if (!authorized()) return { status: 'unauthorized' }
    if (receipt.operationId !== op.operationId || receipt.requestDigest !== digest) return { status: 'conflict' }
    if (receipt.kind === 'busy') return { status: 'busy' }
    const row = this.find(op)
    if (!row || row.sourceDigest !== receipt.sourceDigest) return { status: 'damaged' }
    if (receipt.kind === 'render') return this.readExport(op, row, authorized, receipt)
    const target = receipt.readAttemptId === null ? undefined : this.findRetry(op.ownerScope, receipt.readAttemptId)
    if (receipt.readAttemptId !== null && !target) return { status: 'damaged' }
    return this.readExport(op, row, authorized, target)
  }

  private async readExport(op: ArtifactOperation, row: ExportRow, authorized: () => boolean, attempt?: RetryRow): Promise<Publication> {
    const original = this.work.readSource(op)
    if (!original || row.versionKey !== versionKey(op) || row.sourceDigest !== original.digest) return { status: 'damaged' }
    if (attempt && (attempt.kind !== 'render' || attempt.operationId !== op.operationId || attempt.sourceDigest !== row.sourceDigest)) {
      return { status: 'damaged' }
    }
    const stop = exportStop(attempt ?? row)
    if (stop !== null) return { status: stop }
    const root = join(this.directory, row.versionKey)
    const destination = attempt ? retryPath(root, attempt.attemptId) : root
    const expectedHash = attempt ? attempt.manifestHash : row.manifestHash
    let manifest: ArtifactManifest
    let digest: string
    let alreadyIndexed = false
    try {
      const folder = await statIfPresent(root)
      if (!authorized()) return { status: 'unauthorized' }
      if (!folder) return { status: expectedHash === null ? 'unknown' : 'damaged' }
      if (!folder.isDirectory()) return { status: 'damaged' }
      await registrationPath(root)
      const marker = await statIfPresent(join(root, 'committed'))
      if (!authorized()) return { status: 'unauthorized' }
      if (!marker) return { status: expectedHash === null ? 'unknown' : 'damaged' }
      if (!marker.isDirectory()) return { status: 'damaged' }
      // The version marker can belong to a later attempt if this receipt stopped while we waited for the filesystem.
      const latest = attempt ? this.findRetry(op.ownerScope, attempt.attemptId) : this.find(op)
      if (!latest || latest.sourceDigest !== row.sourceDigest) return { status: 'damaged' }
      const latestStop = exportStop(latest)
      if (latestStop !== null) return { status: latestStop }
      if (attempt) await registrationPath(destination)
      const bytes = await readBounded(join(destination, 'manifest.json'), manifestLimit)
      digest = hash(bytes)
      if (latest.manifestHash !== null && digest !== latest.manifestHash) return { status: 'damaged' }
      alreadyIndexed = latest.manifestHash === digest
      manifest = parseManifest(bytes, op, original, attempt?.attemptId)
      const source = await readBounded(join(destination, 'source.json'), 64 * 1024)
      if (hash(source) !== row.sourceDigest || !source.equals(Buffer.from(JSON.stringify(original.source)))) return { status: 'damaged' }
      for (let index = 0; index < manifest.pages.length; index++) {
        const page = manifest.pages[index]!
        const png = await readBounded(join(destination, pageName(index)), page.bytes)
        if (page.bytes !== png.byteLength || page.sha256 !== hash(png)) return { status: 'damaged' }
        await validateArtifactPage(png)
      }
    } catch {
      return authorized() ? { status: 'damaged' } : { status: 'unauthorized' }
    }
    if (!authorized()) return { status: 'unauthorized' }
    if (!sameSource(this.work.readSource(op), original)) return { status: 'damaged' }
    if (alreadyIndexed) return { status: 'ready', manifest }
    try {
      const indexed = this.work.storageTransaction(this.db, () => {
        if (attempt) {
          this.db.prepare(`UPDATE artifact_export_retry SET manifestHash=? WHERE ownerScope=? AND attemptId=? AND operationId=?
            AND sourceDigest=? AND requestDigest=? AND kind='render' AND manifestHash IS NULL AND stopReason IS NULL`)
            .run(digest, op.ownerScope, attempt.attemptId, op.operationId, row.sourceDigest, attempt.requestDigest)
          const stored = this.findRetry(op.ownerScope, attempt.attemptId)
          return stored?.manifestHash === digest && stored.requestDigest === attempt.requestDigest
        }
        this.db.prepare(`UPDATE artifact_publication SET manifestHash=? WHERE ownerScope=? AND operationId=?
          AND versionKey=? AND sourceDigest=? AND manifestHash IS NULL AND capacityFailure=0 AND stopReason IS NULL`)
          .run(digest, op.ownerScope, op.operationId, row.versionKey, row.sourceDigest)
        return this.find(op)?.manifestHash === digest
      })
      return indexed ? { status: 'ready', manifest } : { status: 'damaged' }
    } catch { return { status: 'unknown' } }
  }

  private writerBusy(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM artifact_publication WHERE manifestHash IS NULL AND capacityFailure=0 AND stopReason IS NULL
      UNION ALL SELECT 1 FROM artifact_export_retry WHERE kind='render' AND manifestHash IS NULL AND stopReason IS NULL
      LIMIT 1`).get()
  }

  private currentRetry(op: ArtifactOperation): RetryRow | undefined {
    return this.db.prepare(`SELECT * FROM artifact_export_retry WHERE ownerScope=? AND operationId=? AND kind='render' AND stopReason IS NULL`)
      .get(op.ownerScope, op.operationId) as unknown as RetryRow | undefined
  }

  private findRetry(ownerScope: string, attemptId: string): RetryRow | undefined {
    return this.db.prepare('SELECT * FROM artifact_export_retry WHERE ownerScope=? AND attemptId=?')
      .get(ownerScope, attemptId) as unknown as RetryRow | undefined
  }

  private recordRetryStop(op: ArtifactOperation, attempt: RetryRow, reason: ExportStop): boolean {
    try {
      return this.work.storageTransaction(this.db, () => {
        const saved = this.db.prepare(`UPDATE artifact_export_retry SET stopReason=? WHERE ownerScope=? AND attemptId=?
          AND operationId=? AND sourceDigest=? AND requestDigest=? AND kind='render' AND manifestHash IS NULL AND stopReason IS NULL`)
          .run(reason, op.ownerScope, attempt.attemptId, op.operationId, attempt.sourceDigest, attempt.requestDigest)
        const stored = this.findRetry(op.ownerScope, attempt.attemptId)
        if (saved.changes !== 1 || stored?.stopReason !== reason || stored.manifestHash !== null
          || stored.requestDigest !== attempt.requestDigest) throw Error('artifact_retry_stop_unconfirmed')
        return true
      })
    } catch { return false }
  }

  private recordStop(op: ArtifactOperation, key: string, sourceDigest: string, reason: StopReason | 'capacity'): boolean {
    const capacityFailure = reason === 'capacity' ? 1 : 0
    const stopReason = reason === 'capacity' ? null : reason
    try {
      return this.work.storageTransaction(this.db, () => {
        const saved = this.db.prepare(`UPDATE artifact_publication SET capacityFailure=?, stopReason=?
          WHERE ownerScope=? AND operationId=? AND versionKey=? AND sourceDigest=?
            AND manifestHash IS NULL AND capacityFailure=0 AND stopReason IS NULL`)
          .run(capacityFailure, stopReason, op.ownerScope, op.operationId, key, sourceDigest)
        const row = this.find(op)
        if (saved.changes !== 1 || row?.versionKey !== key || row.sourceDigest !== sourceDigest || row.manifestHash !== null
          || row.capacityFailure !== capacityFailure || row.stopReason !== stopReason) throw Error('artifact_stop_unconfirmed')
        return true
      })
    } catch { return false }
  }

  private find(op: ArtifactOperation): ExportRow | undefined {
    return this.db.prepare(`SELECT versionKey, sourceDigest, manifestHash, capacityFailure, stopReason
      FROM artifact_publication WHERE ownerScope=? AND operationId=?`)
      .get(op.ownerScope, op.operationId) as unknown as ExportRow | undefined
  }
}
