import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, statfsSync, writeFileSync, type BigIntStats } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ArtifactOperation } from './artifact-work.js'
import { registrationPath } from './dsh-registration-storage.js'
import { openPrivateDatabase, writeTransaction } from './private-sqlite.js'

const registryFile = 'artifact-volume-budget-v1.sqlite'
const workFile = 'artifact-work-v1.sqlite'
const publicationFile = 'artifact-publication-v1.sqlite'
const databaseLimit = 1024 * 1024
const sqliteReadonlyRollback = 776
const writerRun = randomUUID()
const safeName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export const artifactVersionsDirectory = 'artifact-versions'
export const artifactVersionKey = (op: Pick<ArtifactOperation, 'ownerScope' | 'artifactId' | 'version'>) =>
  hash(JSON.stringify([op.ownerScope, op.artifactId, op.version]))
export const artifactRetryKey = (attemptId: string) => hash(attemptId)

export class ArtifactVolumeFull extends Error {}

interface ProfileRecord { id: string; name: string; ino: string; birth: string; quota: number; ready: number }
export interface ArtifactVolumeProfile { readonly id: string; readonly directory: string; readonly token: string }
interface SourceRow { ownerScope: string; operationId: string; artifactId: string; version: string; bytesReserved: number }
interface AttemptRow { ownerScope: string; operationId: string; attemptId: string; bytesReserved: number }
interface PublishedRow { ownerScope: string; operationId: string; sourceDigest: string; manifestHash: string; attemptId?: string }
interface Allocation { readonly allocated: bigint; readonly reserved: bigint }
interface Stage extends Allocation { readonly directory: string; readonly cap: bigint; readonly committed: boolean }
interface ProfileSpace extends Allocation { readonly metadata: Allocation; readonly stages: Map<string, Stage> }
interface VolumeSpace extends Allocation { readonly free: bigint; readonly profiles: Map<string, ProfileSpace> }

const identity = (stat: BigIntStats) => [stat.dev.toString(), stat.ino.toString(), stat.birthtimeNs.toString()]
const allocated = (stat: BigIntStats) => stat.blocks * 512n
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const optionalStat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const operationKey = (op: Pick<SourceRow, 'ownerScope' | 'operationId'>) => JSON.stringify([op.ownerScope, op.operationId])

function boundedDatabase(db: DatabaseSync) {
  const pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size)
  const pages = Math.floor(databaseLimit / pageSize)
  if (pages < 1 || db.prepare('PRAGMA max_page_count=' + pages).get()?.max_page_count !== pages) {
    throw new ArtifactVolumeFull('artifact_database_limit')
  }
  db.exec('PRAGMA temp_store=MEMORY; PRAGMA cache_spill=OFF')
}

function table(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
}

/** The launcher supplies one owned storage root for all profiles in this volume scope. */
export class ArtifactVolumeBudget {
  private held = false
  private constructor(private readonly root: string, private readonly db: DatabaseSync,
    private readonly scope: string, private readonly volume: bigint, private readonly block: bigint,
    private readonly anchor: string[], private readonly catalog: string[], private readonly floor: bigint,
    private readonly freeCeiling?: () => bigint) {}

  static ownsProfilePath(path: string): boolean {
    const profiles = dirname(resolve(path))
    return samePath(basename(profiles), 'profiles') && optionalStat(join(dirname(profiles), registryFile)) !== undefined
  }

  static async open(root: string, minimumFree: number, freeCeiling?: () => bigint): Promise<ArtifactVolumeBudget> {
    if (!Number.isSafeInteger(minimumFree) || minimumFree < 0) throw Error('artifact_volume_floor')
    await registrationPath(root)
    root = realpathSync.native(resolve(root))
    const stat = lstatSync(root, { bigint: true })
    const fs = statfsSync(root, { bigint: true })
    if (!stat.isDirectory() || stat.dev === 0n || stat.ino === 0n || fs.bsize <= 0n) throw Error('artifact_volume_identity')
    const profileRoot = join(root, 'profiles')
    await registrationPath(profileRoot)
    const profiles = lstatSync(profileRoot, { bigint: true })
    if (!profiles.isDirectory() || profiles.dev !== stat.dev) throw Error('artifact_volume_profile_root')
    if (!optionalStat(join(root, registryFile)) && fs.bavail * fs.bsize < BigInt(minimumFree) + BigInt(4 * databaseLimit)) {
      throw new ArtifactVolumeFull('artifact_volume_bootstrap')
    }
    const db = await openPrivateDatabase(root, registryFile, `
      CREATE TABLE volume_identity (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL,
        device TEXT NOT NULL, inode TEXT NOT NULL, birth TEXT NOT NULL, block INTEGER NOT NULL, floor INTEGER NOT NULL) STRICT;
      CREATE TABLE volume_profile (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, ino TEXT NOT NULL UNIQUE, birth TEXT NOT NULL,
        quota INTEGER NOT NULL CHECK(quota>0), ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN(0,1))) STRICT;
      CREATE TABLE volume_writer (profile TEXT NOT NULL REFERENCES volume_profile(id), stage TEXT NOT NULL,
        run TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY(profile, stage)) STRICT;`)
    try {
      boundedDatabase(db)
      const [device, inode, birth] = identity(stat)
      const scope = writeTransaction(db, () => {
        db.prepare('INSERT OR IGNORE INTO volume_identity VALUES(1, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), device!, inode!, birth!, fs.bsize, minimumFree)
        const row = db.prepare('SELECT * FROM volume_identity WHERE id=1').get()!
        if (typeof row.scope !== 'string' || row.device !== device || row.inode !== inode || row.birth !== birth
          || row.block !== Number(fs.bsize) || row.floor !== minimumFree) throw Error('artifact_volume_changed')
        return row.scope
      })
      return new ArtifactVolumeBudget(root, db, scope, stat.dev, fs.bsize, identity(stat),
        identity(lstatSync(join(root, registryFile), { bigint: true })), BigInt(minimumFree), freeCeiling)
    } catch (error) { db.close(); throw error }
  }

  close(): void { this.db.close() }

  transaction<T>(work: () => T): T {
    if (this.held) return work()
    return writeTransaction(this.db, () => {
      this.file(join(this.root, registryFile))
      if (!this.sameIdentity(this.root, this.anchor) || !this.sameIdentity(join(this.root, registryFile), this.catalog)) {
        throw Error('artifact_volume_changed')
      }
      this.held = true
      try { return work() } finally { this.held = false }
    })
  }

  async enroll(directory: string, id: string, quota: number): Promise<ArtifactVolumeProfile> {
    if (!safeName.test(id) || !Number.isSafeInteger(quota) || quota < 1) throw Error('artifact_profile_identity')
    await registrationPath(directory)
    directory = realpathSync.native(resolve(directory))
    const name = basename(directory)
    if (!safeName.test(name) || !samePath(dirname(directory), join(this.root, 'profiles'))) throw Error('artifact_profile_path')
    const token = this.scope + ':' + id
    return this.transaction(() => {
      const stat = this.directory(directory)
      this.queryFile(join(directory, workFile), db => {
        const fields = db.prepare('PRAGMA table_info(artifact_work_config)').all()
        const storedQuota = db.prepare('SELECT quota FROM artifact_work_config WHERE id=1').get()?.quota
        if (storedQuota !== undefined && storedQuota !== quota) throw Error('artifact_changed_quota')
        if (fields.some(field => field.name === 'volumeBinding')) {
          const binding = db.prepare('SELECT volumeBinding FROM artifact_work_config WHERE id=1').get()?.volumeBinding
          if (binding != null && binding !== token) throw Error('artifact_profile_already_bound')
        }
      })
      const row = this.findProfile(id)
      if (row) this.profileDirectory(row, directory, quota)
      else {
        const result = this.db.prepare('INSERT INTO volume_profile (id,name,ino,birth,quota) VALUES(?,?,?,?,?)')
          .run(id, name, stat.ino.toString(), stat.birthtimeNs.toString(), quota)
        if (result.changes !== 1) throw Error('artifact_profile_unconfirmed')
        this.requireSpace(id, 0)
      }
      return { id, directory, token }
    })
  }

  attach(profile: ArtifactVolumeProfile, db: DatabaseSync): void {
    this.transaction(() => {
      const row = this.registered(profile)
      boundedDatabase(db)
      this.inspect()
      if (row.ready === 0) {
        const result = this.db.prepare('UPDATE volume_profile SET ready=1 WHERE id=? AND ready=0').run(profile.id)
        if (result.changes !== 1 || this.findProfile(profile.id)?.ready !== 1) throw Error('artifact_profile_unconfirmed')
      }
    })
  }

  limitDatabase(db: DatabaseSync): void { boundedDatabase(db) }

  canReserve(profile: ArtifactVolumeProfile, bytes: number): boolean {
    return this.transaction(() => {
      this.registered(profile)
      try { this.requireSpace(profile.id, bytes); return true }
      catch (error) { if (error instanceof ArtifactVolumeFull) return false; throw error }
    })
  }

  beginWriter(profile: ArtifactVolumeProfile, directory: string, authorized: () => boolean): void {
    this.transaction(() => {
      this.registered(profile)
      if (!authorized()) throw Error('artifact_publish_access_changed')
      const usage = this.requireSpace(profile.id, 0)
      const stage = this.writableStage(usage, directory)
      const key = relative(profile.directory, stage.directory)
      const previous = this.db.prepare('SELECT run FROM volume_writer WHERE profile=? AND stage=?').get(profile.id, key)
      if (previous) throw Error('artifact_writer_unresolved')
      const stored = this.db.prepare('INSERT INTO volume_writer VALUES (?,?,?,?)').run(profile.id, key, writerRun, process.pid)
      if (stored.changes !== 1) throw Error('artifact_writer_unconfirmed')
    })
  }

  mkdir(profile: ArtifactVolumeProfile, path: string, recursive: boolean, authorized: () => boolean): void {
    this.transaction(() => {
      this.registered(profile)
      this.safeOutputPath(profile, path)
      const usage = this.requireSpace(profile.id, 0)
      const paths = [...usage.stages.values()].some(stage => {
        const parent = dirname(stage.directory)
        const root = basename(parent) === 'retries' ? dirname(parent) : stage.directory
        return path === stage.directory || path === root || path === join(root, 'committed') || path === join(root, 'retries')
      })
      if (path !== join(profile.directory, artifactVersionsDirectory) && !paths) throw Error('artifact_budget_path')
      if (!optionalStat(path) && usage.metadata.reserved < this.block) throw new ArtifactVolumeFull('artifact_directory_limit')
      if (!authorized()) throw Error('artifact_publish_access_changed')
      mkdirSync(path, { recursive, mode: 0o700 })
      this.directory(path)
    })
  }

  write(profile: ArtifactVolumeProfile, directory: string, name: string, bytes: Buffer, authorized: () => boolean): void {
    this.transaction(() => {
      this.registered(profile)
      if (!this.validBodyName(name)) throw Error('artifact_body_name')
      this.safeOutputPath(profile, directory)
      this.directory(directory)
      const usage = this.requireSpace(profile.id, 0)
      const stage = this.writableStage(usage, directory)
      const key = relative(profile.directory, stage.directory)
      if (this.db.prepare('SELECT run FROM volume_writer WHERE profile=? AND stage=?').get(profile.id, key)?.run !== writerRun) {
        throw Error('artifact_writer_unresolved')
      }
      const rounded = (BigInt(bytes.byteLength) + this.block - 1n) / this.block * this.block
      if (rounded > stage.reserved) throw new ArtifactVolumeFull('artifact_reservation_limit')
      if (!authorized()) throw Error('artifact_publish_access_changed')
      const file = openSync(join(directory, name), 'wx', 0o600)
      try {
        writeFileSync(file, bytes)
        fsyncSync(file)
        const written = fstatSync(file, { bigint: true })
        if (written.dev !== this.volume || written.nlink !== 1n || written.size !== BigInt(bytes.byteLength)
          || allocated(written) > rounded) throw Error('artifact_allocation_changed')
      } finally { closeSync(file) }
    })
  }

  /** Reconciliation reads real allocations and treats missing/ambiguous writer evidence conservatively. */
  reconcile(): VolumeSpace { return this.transaction(() => this.inspect()) }

  private inspect(): VolumeSpace {
    let total = this.metadata(this.root, [registryFile], allocated(this.directory(this.root)), this.registryLimit())
    const profiles = new Map<string, ProfileSpace>()
    for (const row of this.db.prepare('SELECT * FROM volume_profile').all() as unknown as ProfileRecord[]) {
      const directory = this.profileDirectory(row)
      const usage = this.inspectProfile(row, directory)
      profiles.set(row.id, usage)
      total = { allocated: total.allocated + usage.allocated, reserved: total.reserved + usage.reserved }
    }
    const fs = statfsSync(this.root, { bigint: true })
    if (fs.bsize !== this.block || fs.bavail < 0n) throw Error('artifact_volume_changed')
    const actual = fs.bavail * fs.bsize
    const ceiling = this.freeCeiling?.() ?? actual
    if (ceiling < 0n) throw Error('artifact_volume_free')
    return { ...total, free: ceiling < actual ? ceiling : actual, profiles }
  }

  private requireSpace(id: string, delta: number): ProfileSpace {
    const volume = this.inspect()
    const config = volume.profiles.get(id)
    const row = this.findProfile(id)
    if (!config || !row) throw Error('artifact_profile_unregistered')
    const increase = BigInt(delta)
    if (config.allocated + config.reserved + increase > BigInt(row.quota)
      || volume.free < this.floor + volume.reserved + increase) throw new ArtifactVolumeFull('artifact_volume_capacity')
    return config
  }

  private inspectProfile(profile: ProfileRecord, directory: string): ProfileSpace {
    const work = this.queryFile(join(directory, workFile), db => {
      this.checkSchema(db, 4)
      return {
        sources: db.prepare('SELECT ownerScope,operationId,artifactId,version,bytesReserved FROM artifact_work').all() as unknown as SourceRow[],
        tries: table(db, 'artifact_export_reservation') ? db.prepare('SELECT ownerScope,operationId,attemptId,bytesReserved FROM artifact_export_reservation WHERE bytesReserved>0')
          .all() as unknown as AttemptRow[] : [],
      }
    })
    if (!work && profile.ready === 1) throw Error('artifact_profile_ledger_missing')
    const committed = this.queryFile(join(directory, publicationFile), db => {
      this.checkSchema(db, 4)
      const published = db.prepare('SELECT ownerScope,operationId,sourceDigest,manifestHash FROM artifact_publication WHERE manifestHash IS NOT NULL')
        .all() as unknown as PublishedRow[]
      if (table(db, 'artifact_export_retry')) published.push(...db.prepare(
        "SELECT ownerScope,operationId,attemptId,sourceDigest,manifestHash FROM artifact_export_retry WHERE kind='render' AND manifestHash IS NOT NULL")
        .all() as unknown as PublishedRow[])
      return new Map(published.map(row => [this.stageId(row, row.attemptId), row]))
    }) ?? new Map<string, PublishedRow>()
    const sources = new Map(work?.sources.map(row => [operationKey(row), row]) ?? [])
    const outputs = join(directory, artifactVersionsDirectory)
    const stages = new Map<string, Stage>()
    const expectedFolders = new Set<string>([outputs])
    const versionFolders = new Set<string>()
    const inspectStage = (row: SourceRow, cap: number, attemptId?: string) => {
      const root = join(outputs, artifactVersionKey(row))
      const body = attemptId ? join(root, 'retries', artifactRetryKey(attemptId)) : root
      expectedFolders.add(root)
      expectedFolders.add(body)
      versionFolders.add(root)
      if (attemptId) expectedFolders.add(dirname(body))
      const id = this.stageId(row, attemptId)
      const receipt = committed.get(id)
      const fileBytes = this.bodyAllocation(body, !attemptId)
      const complete = receipt !== undefined && this.committed(root, body, receipt)
      if (receipt && !complete) throw Error('artifact_committed_allocation_unresolved')
      committed.delete(id)
      const maximum = BigInt(cap)
      if (fileBytes > maximum) throw new ArtifactVolumeFull('artifact_reservation_limit')
      stages.set(body, { directory: body, cap: maximum, allocated: fileBytes, reserved: complete ? 0n : maximum - fileBytes, committed: complete })
    }
    for (const source of sources.values()) inspectStage(source, source.bytesReserved)
    for (const attempt of work?.tries ?? []) {
      const original = sources.get(operationKey(attempt))
      if (!original) throw Error('artifact_reservation_unresolved')
      inspectStage(original, attempt.bytesReserved, attempt.attemptId)
    }
    if (committed.size) throw Error('artifact_committed_reservation_missing')
    let directories = allocated(this.directory(directory))
    if (optionalStat(outputs)) directories += this.inspectDirectories(outputs, expectedFolders, versionFolders, stages)
    const metadata = this.metadata(directory, [workFile, publicationFile], directories, this.profileLimit())
    let used = metadata.allocated
    let reserved = metadata.reserved
    for (const stage of stages.values()) { used += stage.allocated; reserved += stage.reserved }
    return { allocated: used, reserved, metadata, stages }
  }

  private inspectDirectories(path: string, expected: Set<string>, versions: Set<string>, stages: Map<string, Stage>): bigint {
    const present = this.directory(path)
    if (!expected.has(path)) throw Error('artifact_untracked_directory')
    let size = allocated(present)
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'committed' && versions.has(path)) {
          size += allocated(this.directory(child))
          if (readdirSync(child).length !== 0) throw Error('artifact_commit_marker_contents')
        } else size += this.inspectDirectories(child, expected, versions, stages)
      } else if (!entry.isFile() || !this.validBodyName(entry.name) || !stages.has(path)) {
        throw Error('artifact_untracked_file')
      }
    }
    return size
  }

  private bodyAllocation(path: string, versionRoot: boolean): bigint {
    if (!optionalStat(path)) return 0n
    this.directory(path)
    let total = 0n
    for (const name of readdirSync(path)) {
      if (versionRoot && (name === 'retries' || name === 'committed')) continue
      if (!this.validBodyName(name)) throw Error('artifact_untracked_file')
      total += allocated(this.file(join(path, name)))
    }
    return total
  }

  private committed(root: string, body: string, row: PublishedRow): boolean {
    const marker = join(root, 'committed')
    if (!optionalStat(marker)) return false
    this.directory(marker)
    if (readdirSync(marker).length) return false
    const bytes = this.boundedRead(join(body, 'manifest.json'), 8192)
    if (hash(bytes) !== row.manifestHash) return false
    const value = JSON.parse(bytes.toString('utf8'))
    if (!value || value.operationId !== row.operationId || value.attemptId !== row.attemptId || value.sourceDigest !== row.sourceDigest
      || !Array.isArray(value.pages) || value.pages.length < 1 || value.pages.length > 20) return false
    if (hash(this.boundedRead(join(body, 'source.json'), 64 * 1024)) !== row.sourceDigest) return false
    return value.pages.every((page: { bytes?: number; sha256?: string }, index: number) => {
      if (!page || !isDigest(page.sha256) || !Number.isSafeInteger(page.bytes) || page.bytes! < 1 || page.bytes! > 4 * 1024 * 1024) return false
      const content = this.boundedRead(join(body, `page-${index + 1}.png`), page.bytes!)
      return content.byteLength === page.bytes && hash(content) === page.sha256
    })
  }

  private boundedRead(path: string, limit: number): Buffer {
    const before = this.file(path)
    if (before.size < 1n || before.size > BigInt(limit)) throw Error('artifact_budget_file_size')
    const file = openSync(path, 'r')
    try {
      const found = fstatSync(file, { bigint: true })
      if (found.dev !== before.dev || found.ino !== before.ino || found.size !== before.size) throw Error('artifact_budget_file_changed')
      const bytes = Buffer.alloc(Number(found.size))
      for (let offset = 0; offset < bytes.length;) {
        const count = readSync(file, bytes, offset, bytes.length - offset, offset)
        if (!count) throw Error('artifact_budget_file_changed')
        offset += count
      }
      return bytes
    } finally { closeSync(file) }
  }

  private metadata(directory: string, databases: string[], directories: bigint, limit: bigint): Allocation {
    let size = directories
    for (const file of databases) {
      const path = join(directory, file)
      if (optionalStat(path + '-wal') || optionalStat(path + '-shm')) throw Error('artifact_budget_journal_mode')
      for (const candidate of [path, path + '-journal']) {
        if (optionalStat(candidate)) size += allocated(this.file(candidate))
      }
    }
    if (size > limit) throw new ArtifactVolumeFull('artifact_metadata_limit')
    return { allocated: size, reserved: limit - size }
  }

  private profileLimit(): bigint { return BigInt(6 * databaseLimit) + this.block * 64n }
  private registryLimit(): bigint { return BigInt(3 * databaseLimit) + this.block * 32n }

  private registered(profile: ArtifactVolumeProfile): ProfileRecord {
    const record = this.findProfile(profile.id)
    if (!record || profile.token !== this.scope + ':' + profile.id) throw Error('artifact_profile_unregistered')
    this.profileDirectory(record, profile.directory)
    return record
  }

  private findProfile(id: string): ProfileRecord | undefined {
    return this.db.prepare('SELECT * FROM volume_profile WHERE id=?').get(id) as unknown as ProfileRecord | undefined
  }

  private profileDirectory(row: ProfileRecord, expected?: string, quota?: number): string {
    const area = join(this.root, 'profiles')
    this.directory(area)
    const path = join(area, row.name)
    const info = this.directory(path)
    if (!safeName.test(row.name) || info.ino.toString() !== row.ino || info.birthtimeNs.toString() !== row.birth
      || (expected !== undefined && !samePath(path, expected)) || (quota !== undefined && quota !== row.quota)) {
      throw Error('artifact_profile_changed')
    }
    return path
  }

  private safeOutputPath(profile: ArtifactVolumeProfile, path: string): void {
    const outputs = join(profile.directory, artifactVersionsDirectory)
    if (resolve(path) !== path || (path !== outputs && !path.startsWith(outputs + sep))) throw Error('artifact_budget_path')
    for (let candidate = path; candidate !== profile.directory; candidate = dirname(candidate)) {
      if (optionalStat(candidate)) this.directory(candidate)
    }
  }

  private writableStage(usage: ProfileSpace, path: string): Stage {
    const stage = usage.stages.get(path)
    if (!stage || stage.committed) throw Error('artifact_reservation_unresolved')
    return stage
  }

  private queryFile<T>(path: string, query: (db: DatabaseSync) => T): T | undefined {
    if (!optionalStat(path)) return
    this.file(path)
    const read = (readOnly: boolean) => {
      const db = new DatabaseSync(path, { readOnly })
      try { db.exec('PRAGMA busy_timeout=1000; PRAGMA query_only=ON'); return query(db) } finally { db.close() }
    }
    try { return read(true) }
    catch (error) {
      if (!this.held || !(error instanceof Error) || (error as Error & { errcode?: number }).errcode !== sqliteReadonlyRollback) throw error
      // SQLite needs a writable handle to roll back its hot journal. This handle runs only the same read query.
      this.file(path)
      return read(false)
    }
  }

  private checkSchema(db: DatabaseSync, current: number): void {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if (!Number.isInteger(version) || version < 1 || version > current) throw Error('artifact_budget_ledger_version')
  }

  private validBodyName(name: string): boolean {
    return name === 'source.json' || name === 'manifest.json' || /^page-(?:[1-9]|1[0-9]|20)\.png$/.test(name)
  }

  private stageId(row: Pick<SourceRow, 'ownerScope' | 'operationId'>, attempt?: string) {
    return JSON.stringify([row.ownerScope, row.operationId, attempt ?? null])
  }

  private file(path: string): BigIntStats {
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== this.volume) throw Error('artifact_budget_file')
    return stat
  }

  private directory(path: string): BigIntStats {
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isDirectory() || stat.dev !== this.volume || !samePath(realpathSync.native(path), path)) throw Error('artifact_budget_directory')
    return stat
  }

  private sameIdentity(path: string, before: string[]): boolean {
    const stat = lstatSync(path, { bigint: true })
    return !stat.isSymbolicLink() && samePath(realpathSync.native(path), path) && identity(stat).every((item, index) => item === before[index])
  }
}
