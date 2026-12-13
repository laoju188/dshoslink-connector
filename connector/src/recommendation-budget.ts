import { createHash, randomUUID } from 'node:crypto'
import { uptime } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { featureSettingTable, openFeatureSettingDatabase, protectFeatureSetting, readTransaction, writeTransaction } from './private-sqlite.js'
import { installLedgerIndexes, reserveLedgerWrite, reserveSettingReceipt } from './feature-ledger-growth.js'
import { sameRecommendationOrigin, type RecommendationOrigin } from './recommendation-adoption.js'
import { validTaskOperationId } from './session-task-receipts.js'

export interface RecommendationSettings { readonly enabled: boolean; readonly revision: number }
export interface RecommendationSettingChange { readonly operationId: string; readonly expectedRevision: number; readonly enabled: boolean }
export type RecommendationSettingReceipt =
  | { readonly status: 'saved' | 'conflict'; readonly settings: RecommendationSettings }
  | { readonly status: 'not-saved' | 'operation-conflict' | 'unknown' | 'invalid' | 'unauthorized' }
interface StoredSettings { enabled: number; revision: number; lastDay: string; timeZone: string; dailyLimit: number }
interface SettingKey { readonly owner: string; readonly operationId: string }
interface SettingRow { expectedRevision: number; requested: number; status: 'saved' | 'conflict'; enabled: number; revision: number }
interface SettingUpdate {
  readonly receipt: RecommendationSettingReceipt
  readonly settings?: RecommendationSettings
  readonly applied: boolean
  readonly pauseHost?: true
}
export interface RecommendationAttempt { readonly id: string; readonly origin: RecommendationOrigin }
export type RecommendationEnd = 'complete' | 'cancelled' | 'timeout' | 'error' | 'restart' | 'skipped'
export interface RecommendationUsage { readonly input: number; readonly output: number }
interface BudgetOptions { timeZone: string; assertOwner: () => void; dailyLimit?: number; now?: () => number; uptimeMs?: () => number }
interface Clock { readonly timeMs: number; readonly uptimeMs: number }
export const RECOMMENDATION_INTERVAL_MS = 60_000
const CALENDAR_CLOCK_SKEW_MS = 5_000

const dayFormat = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone,
  year: 'numeric', month: '2-digit', day: '2-digit', calendar: 'iso8601', numberingSystem: 'latn' })

/** One ledger for both settings and local model attempts in the host profile. */
export class RecommendationBudget {
  private disablePending = false
  private dailyCalls?: { day: string; version: number; count: number }

  private constructor(private readonly db: DatabaseSync, private readonly owner: () => void,
    private readonly dateFormat: Intl.DateTimeFormat, private readonly uptimeMs: () => number,
    private readonly now: () => number, private readonly calendarAnchor: Clock) {}

  static async open(directory: string, options: BudgetOptions): Promise<RecommendationBudget> {
    const quota = options.dailyLimit ?? 50
    if (!Number.isSafeInteger(quota) || quota < 1 || quota > 50) throw Error('recommendation_daily_limit')
    const dateFormat = dayFormat(options.timeZone)
    const timeZone = dateFormat.resolvedOptions().timeZone
    options.assertOwner()
    const db = await openFeatureSettingDatabase(directory, 'recommendation', `
      CREATE TABLE recommendation_settings (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        revision INTEGER NOT NULL, lastDay TEXT NOT NULL, timeZone TEXT NOT NULL, dailyLimit INTEGER NOT NULL) STRICT;
      CREATE TABLE recommendation_attempt (id TEXT PRIMARY KEY NOT NULL, turnKey TEXT NOT NULL UNIQUE, day TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('prepared', 'started', 'abandoned', 'terminal'))) STRICT;
      CREATE INDEX recommendation_attempt_phase ON recommendation_attempt(phase);
      CREATE INDEX recommendation_attempt_day ON recommendation_attempt(day);`, `
      CREATE TABLE recommendation_setting_change (owner TEXT NOT NULL, operationId TEXT NOT NULL,
        expectedRevision INTEGER NOT NULL, requested INTEGER NOT NULL CHECK(requested IN (0, 1)),
        status TEXT NOT NULL CHECK(status IN ('saved', 'conflict')),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), revision INTEGER NOT NULL,
      PRIMARY KEY (owner, operationId)) STRICT;`)
    try {
      options.assertOwner()
      const uptimeMs = options.uptimeMs ?? (() => Math.floor(uptime() * 1000))
      const now = options.now ?? Date.now
      const calendarAnchor = { timeMs: now(), uptimeMs: uptimeMs() }
      if (!Number.isSafeInteger(calendarAnchor.timeMs) || !Number.isSafeInteger(calendarAnchor.uptimeMs) ||
        calendarAnchor.uptimeMs < 0) throw Error('recommendation_clock')
      const storedTimeZone = writeTransaction(db, () => {
        const table = featureSettingTable(db, 'recommendation')
        db.prepare(`INSERT OR IGNORE INTO ${table} VALUES(1, 0, 0, '', ?, ?)`).run(timeZone, quota)
        const existing = db.prepare(`SELECT timeZone, dailyLimit FROM ${table} WHERE id=1`).get()
        if (typeof existing?.timeZone !== 'string' || existing.dailyLimit !== quota) throw Error('recommendation_budget_configuration')
        // Keep the legacy schema version and positional inserts valid on rollback.
        db.exec(`
          CREATE TABLE IF NOT EXISTS recommendation_clock (id INTEGER PRIMARY KEY CHECK(id=1),
            timeMs INTEGER NOT NULL, uptimeMs INTEGER NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS recommendation_local_attempt (id TEXT PRIMARY KEY NOT NULL,
            startedAt INTEGER, endReason TEXT, remote TEXT, inputTokens INTEGER, outputTokens INTEGER) STRICT;`)
        db.prepare('INSERT OR IGNORE INTO recommendation_clock VALUES(1, ?, ?)')
          .run(calendarAnchor.timeMs, calendarAnchor.uptimeMs)
        const clock = RecommendationBudget.advanceIntervalClock(db, calendarAnchor.uptimeMs)
        // Older started rows have no recorded start time. Keep their meaning and
        // impose an initial interval from recovery instead of guessing when they sent.
        db.prepare(`INSERT INTO recommendation_local_attempt (id,startedAt,endReason,remote)
          SELECT id,?,'restart','unknown' FROM recommendation_attempt a WHERE phase='started'
          AND NOT EXISTS (SELECT 1 FROM recommendation_local_attempt l WHERE l.id=a.id)`).run(clock)
        db.exec(`UPDATE recommendation_local_attempt SET endReason='restart',
          remote=CASE WHEN startedAt IS NULL THEN NULL ELSE 'unknown' END WHERE endReason IS NULL;
          UPDATE recommendation_attempt SET phase='abandoned' WHERE phase='prepared';`)
        return existing.timeZone
      })
      installLedgerIndexes(db, {
        recommendation_change_owner: 'recommendation_setting_change(owner)',
        recommendation_last_start: 'recommendation_local_attempt(startedAt) WHERE startedAt IS NOT NULL',
        recommendation_open: 'recommendation_local_attempt(endReason) WHERE endReason IS NULL',
      })
      return new RecommendationBudget(db, options.assertOwner,
        storedTimeZone === timeZone ? dateFormat : dayFormat(storedTimeZone), uptimeMs, now, calendarAnchor)
    } catch (error) {
      db.close()
      throw error
    }
  }

  private static intervalTime(db: DatabaseSync, uptimeMs: number): number {
    const last = db.prepare('SELECT timeMs,uptimeMs FROM recommendation_clock WHERE id=1').get() as unknown as Clock
    // Used only for the minimum call interval. A reboot can discard elapsed
    // time but a wall-clock edit cannot shorten the remaining interval.
    const timeMs = last.timeMs + Math.max(0, uptimeMs - last.uptimeMs)
    if (!Number.isSafeInteger(uptimeMs) || uptimeMs < 0 || !Number.isSafeInteger(timeMs)) throw Error('recommendation_clock')
    return timeMs
  }

  private static advanceIntervalClock(db: DatabaseSync, uptimeMs: number): number {
    const timeMs = RecommendationBudget.intervalTime(db, uptimeMs)
    db.prepare('UPDATE recommendation_clock SET timeMs=?,uptimeMs=? WHERE id=1').run(timeMs, uptimeMs)
    return timeMs
  }

  settings(): RecommendationSettings {
    const stored = this.readSettings()
    return { enabled: stored.enabled === 1, revision: stored.revision }
  }

  setEnabled(expectedRevision: number, enabled: boolean): 'saved' | 'conflict' | 'not-saved' {
    const { receipt: result } = this.changeSetting(expectedRevision, enabled)
    return result.status === 'saved' || result.status === 'conflict' ? result.status : 'not-saved'
  }

  updateSetting(ownerScope: string, change: RecommendationSettingChange): RecommendationSettingReceipt {
    return this.updateSettingWithSnapshot(ownerScope, change).receipt
  }

  updateSettingWithSnapshot(ownerScope: string, change: RecommendationSettingChange): SettingUpdate {
    const key = this.settingKey(ownerScope, change.operationId)
    if (!key || !Number.isSafeInteger(change.expectedRevision) || change.expectedRevision < 0 || typeof change.enabled !== 'boolean') {
      return { receipt: { status: 'invalid' }, applied: false }
    }
    return this.changeSetting(change.expectedRevision, change.enabled, key)
  }

  settingReceipt(ownerScope: string, operationId: string): RecommendationSettingReceipt {
    const key = this.settingKey(ownerScope, operationId)
    if (!key) return { status: 'invalid' }
    try {
      this.owner()
      const saved = this.findSetting(key)
      return saved ? { status: saved.status, settings: { enabled: saved.enabled === 1, revision: saved.revision } } : { status: 'unknown' }
    } catch {
      return { status: 'unknown' }
    }
  }

  latestSettingOperation(ownerScope: string): string | undefined {
    this.owner()
    const owner = this.settingOwner(ownerScope)
    if (!owner) return
    const row = this.db.prepare('SELECT operationId FROM recommendation_setting_change WHERE owner=? ORDER BY rowid DESC LIMIT 1')
      .get(owner)
    return typeof row?.operationId === 'string' ? row.operationId : undefined
  }

  readSettingSnapshot(ownerScope: string, operationId?: string, desktopRecovery = false) {
    return readTransaction(this.db, () => ({
      settings: this.settings(),
      receipt: operationId === undefined ? undefined : this.settingReceipt(ownerScope, operationId),
      recentDesktopOperationId: desktopRecovery ? this.latestSettingOperation(ownerScope) : undefined,
    }))
  }

  isEnabled(): boolean {
    return !this.disablePending && this.settings().enabled
  }

  allows(origin: Pick<RecommendationOrigin, 'settingsRevision'>): boolean {
    const current = this.settings()
    return !this.disablePending && current.enabled && current.revision === origin.settingsRevision
  }

  private changeSetting(expectedRevision: number, enabled: boolean, key?: SettingKey): SettingUpdate {
    let canBeClose = !enabled
    try {
      this.owner()
      const outcome = writeTransaction(this.db, (): SettingUpdate => {
        const old = key && this.findSetting(key)
        if (old) {
          canBeClose = false
          const receipt: RecommendationSettingReceipt = old.expectedRevision === expectedRevision && old.requested === Number(enabled)
            ? { status: old.status, settings: { enabled: old.enabled === 1, revision: old.revision } }
            : { status: 'operation-conflict' }
          return { receipt, settings: this.settings(), applied: false }
        }
        const current = this.settings()
        const matches = current.revision === expectedRevision
        canBeClose = matches && !enabled
        if (canBeClose) this.disablePending = true
        if (key) reserveSettingReceipt(this.db, current.enabled, matches, enabled)
        const settings = matches ? { enabled, revision: current.revision + 1 } : current
        const status = matches ? 'saved' : 'conflict'
        if (matches) {
          const table = featureSettingTable(this.db, 'recommendation')
          this.db.prepare(`UPDATE ${table} SET enabled=?, revision=? WHERE id=1`).run(Number(enabled), settings.revision)
          const written = this.settings()
          if (written.enabled !== enabled || written.revision !== settings.revision) throw Error('recommendation_setting_unconfirmed')
        }
        if (key) {
          const inserted = this.db.prepare('INSERT INTO recommendation_setting_change VALUES(?, ?, ?, ?, ?, ?, ?)')
            .run(key.owner, key.operationId, expectedRevision, Number(enabled), status, Number(settings.enabled), settings.revision)
          if (inserted.changes !== 1) throw Error('recommendation_receipt_unconfirmed')
        }
        protectFeatureSetting(this.db, 'recommendation', settings.enabled)
        return { receipt: { status, settings }, settings, applied: matches }
      })
      if (outcome.applied) this.disablePending = false
      return outcome
    } catch {
      if (canBeClose) {
        this.disablePending = true
        return { receipt: { status: 'not-saved' }, applied: false, pauseHost: true }
      }
      return { receipt: { status: 'not-saved' }, applied: false }
    }
  }

  private settingKey(ownerScope: string, operationId: string): SettingKey | undefined {
    const owner = this.settingOwner(ownerScope)
    if (!owner || !validTaskOperationId(operationId)) return
    return { owner, operationId }
  }

  private settingOwner(ownerScope: string): string | undefined {
    if (typeof ownerScope === 'string' && ownerScope.length > 0 && ownerScope.length <= 256) {
      return createHash('sha256').update(ownerScope).digest('hex')
    }
  }

  private findSetting(key: SettingKey): SettingRow | undefined {
    return this.db.prepare('SELECT expectedRevision, requested, status, enabled, revision FROM recommendation_setting_change WHERE owner=? AND operationId=?')
      .get(key.owner, key.operationId) as unknown as SettingRow | undefined
  }

  private calendarDay(lastDay: string, uptimeMs: number): string {
    const wall = this.now()
    const expected = this.calendarAnchor.timeMs + Math.max(0, uptimeMs - this.calendarAnchor.uptimeMs)
    if (!Number.isSafeInteger(wall) || !Number.isSafeInteger(uptimeMs) || uptimeMs < 0 ||
      !Number.isSafeInteger(expected)) throw Error('recommendation_clock')
    // Anchor each open to the current wall date so a normal shutdown counts
    // toward the next calendar day. While open, hold back large forward jumps.
    const parts = this.dateFormat.formatToParts(wall > expected + CALENDAR_CLOCK_SKEW_MS ? expected : wall)
    const date = ['year', 'month', 'day'].map(part => parts.find(value => value.type === part)!.value).join('-')
    return date < lastDay ? lastDay : date
  }

  private calls(day: string): number {
    // A busy day may have many skipped turns. Only start() adds a charge on
    // this connection. data_version changes when a different writer commits.
    const version = Number(this.db.prepare('PRAGMA data_version').get()!.data_version)
    if (this.dailyCalls?.day === day && this.dailyCalls.version === version) return this.dailyCalls.count
    const count = Number(this.db.prepare(`SELECT count(*) n FROM recommendation_attempt a LEFT JOIN recommendation_local_attempt l
      ON l.id=a.id WHERE a.day=? AND (l.id IS NULL OR l.startedAt IS NOT NULL)`).get(day)!.n)
    this.dailyCalls = { day, version, count }
    return count
  }

  private lastStart(): number | null {
    return this.db.prepare('SELECT max(startedAt) AS time FROM recommendation_local_attempt WHERE startedAt IS NOT NULL')
      .get()!.time as number | null
  }

  private localOpen(): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM recommendation_local_attempt WHERE endReason IS NULL LIMIT 1').get())
  }

  limitReached(): boolean {
    const stored = this.readSettings()
    return this.calls(this.calendarDay(stored.lastDay, this.uptimeMs())) >= stored.dailyLimit
  }

  /** Remember the turn even when a local task or the interval makes it ineligible. */
  prepare(origin: RecommendationOrigin): RecommendationAttempt | undefined {
    this.owner()
    if (this.disablePending) return
    const turnKey = createHash('sha256').update(JSON.stringify([
      origin.ownerScope, origin.workspaceId, origin.sessionId, origin.turnId,
    ])).digest('hex')
    return writeTransaction(this.db, () => {
      const current = this.readSettings()
      if (current.enabled !== 1 || current.revision !== origin.settingsRevision
        || this.db.prepare('SELECT 1 FROM recommendation_attempt WHERE turnKey=?').get(turnKey)) return
      const elapsed = this.uptimeMs()
      const day = this.calendarDay(current.lastDay, elapsed)
      const time = RecommendationBudget.intervalTime(this.db, elapsed)
      reserveLedgerWrite(this.db, 'turn', time)
      this.db.prepare('UPDATE recommendation_clock SET timeMs=?,uptimeMs=? WHERE id=1').run(time, elapsed)
      const lastStart = this.lastStart()
      const skipped = this.localOpen() || (lastStart !== null && time - lastStart < RECOMMENDATION_INTERVAL_MS)
        || this.calls(day) >= current.dailyLimit
      const id = randomUUID()
      const saved = this.db.prepare('INSERT INTO recommendation_attempt VALUES(?, ?, ?, ?)').run(id, turnKey, day, skipped ? 'abandoned' : 'prepared')
      const local = this.db.prepare('INSERT INTO recommendation_local_attempt (id,endReason) VALUES(?,?)').run(id, skipped ? 'skipped' : null)
      if (saved.changes !== 1 || local.changes !== 1) throw Error('recommendation_attempt_unconfirmed')
      if (!skipped) return Object.freeze({ id, origin: Object.freeze({ ...origin }) })
    })
  }

  /** Persist the attempt before the caller begins consuming the official stream. */
  start(attempt: RecommendationAttempt, current: RecommendationOrigin | undefined): boolean {
    this.owner()
    if (!current || !sameRecommendationOrigin(attempt.origin, current) || this.disablePending) return false
    return writeTransaction(this.db, () => {
      const settings = this.readSettings()
      if (settings.enabled !== 1 || settings.revision !== current.settingsRevision) return false
      const elapsed = this.uptimeMs()
      const day = this.calendarDay(settings.lastDay, elapsed)
      const time = RecommendationBudget.advanceIntervalClock(this.db, elapsed)
      const lastStart = this.lastStart()
      if (this.calls(day) >= settings.dailyLimit || (lastStart !== null && time - lastStart < RECOMMENDATION_INTERVAL_MS)) return false
      this.dailyCalls = undefined
      const changed = this.db.prepare("UPDATE recommendation_attempt SET day=?,phase='started' WHERE id=? AND phase='prepared'").run(day, attempt.id)
      if (changed.changes !== 1) return false
      if (this.db.prepare('UPDATE recommendation_local_attempt SET startedAt=? WHERE id=? AND endReason IS NULL').run(time, attempt.id).changes !== 1) {
        throw Error('recommendation_attempt_start_unconfirmed')
      }
      const table = featureSettingTable(this.db, 'recommendation')
      this.db.prepare(`UPDATE ${table} SET lastDay=? WHERE id=1`).run(day)
      return true
    })
  }

  end(attempt: RecommendationAttempt, reason: RecommendationEnd, terminal = false, usage?: RecommendationUsage): void {
    this.owner()
    writeTransaction(this.db, () => {
      const changed = this.db.prepare(`UPDATE recommendation_local_attempt SET endReason=?,
        remote=CASE WHEN startedAt IS NULL THEN NULL ELSE ? END,inputTokens=?,outputTokens=?
        WHERE id=? AND endReason IS NULL`).run(reason, terminal ? 'complete' : 'unknown', usage?.input ?? null, usage?.output ?? null, attempt.id)
      if (changed.changes !== 1) return
      this.db.prepare("UPDATE recommendation_attempt SET phase='abandoned' WHERE id=? AND phase='prepared'").run(attempt.id)
      if (terminal) this.db.prepare("UPDATE recommendation_attempt SET phase='terminal' WHERE id=? AND phase='started'").run(attempt.id)
    })
  }

  close(): void {
    try { writeTransaction(this.db, () => RecommendationBudget.advanceIntervalClock(this.db, this.uptimeMs())) }
    catch { /* Keep the last committed clock anchor. */ }
    finally { this.db.close() }
  }

  private readSettings(): StoredSettings {
    this.owner()
    return readTransaction(this.db, () => {
      const table = featureSettingTable(this.db, 'recommendation')
      return this.db.prepare(`SELECT enabled, revision, lastDay, timeZone, dailyLimit FROM ${table} WHERE id=1`)
        .get() as unknown as StoredSettings
    })
  }
}
