import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { registrationPath } from './dsh-registration-storage.js'
import type { PairingV1HttpResponse } from './pairing-backend.js'
import { featureSettingTable, openFeatureSettingDatabase, protectFeatureSetting, readTransaction, writeTransaction } from './private-sqlite.js'
import { installLedgerIndexes, reserveSettingReceipt } from './feature-ledger-growth.js'
import type { RecommendationSettings as Settings, RecommendationSettingReceipt as Receipt } from './recommendation-budget.js'
import { parseFeatureSettingsRequest, RECOMMENDATION_SETTINGS_MAX_BYTES, type FeatureSettingsRequest, type SettingsAccess } from './recommendation-settings.js'

export const EXPERT_SETTINGS_PATH = '/dshos/v1/expert-settings'
const empty = (status: number): PairingV1HttpResponse => ({ status, body: '' })
type Stored = { readonly expectedRevision: number; readonly requested: number; readonly status: 'saved' | 'conflict';
  readonly enabled: number; readonly revision: number }

export class ProfileExpertSettings {
  private closed = false
  private disablePending = false
  private database?: DatabaseSync
  private opening?: Promise<{ db: DatabaseSync; profileKey: string }>

  constructor(private readonly directory: string) {}

  private store() {
    return this.opening ??= this.open().catch(error => { this.opening = undefined; throw error })
  }

  private async open() {
    await registrationPath(this.directory)
    await mkdir(this.directory, { recursive: true })
    const profileKey = await realpath(this.directory)
    if (this.closed) throw Error('expert_settings_closed')
    const db = await openFeatureSettingDatabase(this.directory, 'expert', `
      CREATE TABLE expert_preference (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        revision INTEGER NOT NULL) STRICT;
      INSERT INTO expert_preference VALUES(1,1,0);
      CREATE TABLE expert_setting_change (owner TEXT NOT NULL, operationId TEXT NOT NULL, expectedRevision INTEGER NOT NULL,
        requested INTEGER NOT NULL CHECK(requested IN (0,1)), status TEXT NOT NULL CHECK(status IN ('saved','conflict')),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL, PRIMARY KEY(owner,operationId)) STRICT;`)
    if (this.closed) { db.close(); throw Error('expert_settings_closed') }
    try {
      installLedgerIndexes(db, { expert_change_owner: 'expert_setting_change(owner)' })
    } catch (error) { db.close(); throw error }
    this.database = db
    return { db, profileKey }
  }

  private settings(db: DatabaseSync): Settings {
    return readTransaction(db, () => {
      const table = featureSettingTable(db, 'expert')
      const row = db.prepare(`SELECT enabled,revision FROM ${table} WHERE id=1`).get()
      if (typeof row?.revision !== 'number') throw Error('expert_settings_missing')
      return { enabled: row.enabled === 1, revision: row.revision }
    })
  }

  async roleRevision(): Promise<number | undefined> {
    try {
      const { db } = await this.store()
      if (this.closed || this.disablePending) return
      const setting = this.settings(db)
      if (setting.enabled) return setting.revision
    } catch { /* An unreadable preference cannot authorize a new role. */ }
  }

  roleAllowed(revision: number | undefined): boolean {
    if (revision === undefined || this.closed || this.disablePending || !this.database) return false
    try {
      const setting = this.settings(this.database)
      return setting.enabled && setting.revision === revision
    } catch { return false }
  }

  private change(db: DatabaseSync, scope: string, request: Exclude<FeatureSettingsRequest, { action: 'get' }>): Receipt {
    const read = () => db.prepare('SELECT expectedRevision,requested,status,enabled,revision FROM expert_setting_change WHERE owner=? AND operationId=?')
      .get(scope, request.operationId) as Stored | undefined
    const oldReceipt = (row: Stored): Receipt => ({ status: row.status, settings: { enabled: row.enabled === 1, revision: row.revision } })
    if (request.action === 'receipt') {
      const old = read()
      return old ? oldReceipt(old) : { status: 'unknown' }
    }
    let closing = !request.enabled, applied = false
    try {
      const result = writeTransaction(db, (): Receipt => {
        const old = read()
        if (old) {
          closing = false
          return old.expectedRevision === request.expectedRevision && old.requested === Number(request.enabled)
            ? oldReceipt(old) : { status: 'operation-conflict' }
        }
        const current = this.settings(db)
        const matches = current.revision === request.expectedRevision
        closing = matches && !request.enabled
        if (closing) this.disablePending = true
        reserveSettingReceipt(db, current.enabled, matches, request.enabled)
        const settings = matches ? { enabled: request.enabled, revision: current.revision + 1 } : current
        const status = matches ? 'saved' : 'conflict'
        if (matches) {
          const table = featureSettingTable(db, 'expert')
          if (db.prepare(`UPDATE ${table} SET enabled=?, revision=? WHERE id=1`)
            .run(Number(settings.enabled), settings.revision).changes !== 1) throw Error('expert_setting_unconfirmed')
          applied = true
        }
        const inserted = db.prepare('INSERT INTO expert_setting_change VALUES(?,?,?,?,?,?,?)')
          .run(scope, request.operationId, request.expectedRevision, Number(request.enabled), status, Number(settings.enabled), settings.revision)
        if (inserted.changes !== 1) throw Error('expert_receipt_unconfirmed')
        protectFeatureSetting(db, 'expert', settings.enabled)
        return { status, settings }
      })
      if (applied) this.disablePending = false
      return result
    } catch {
      if (closing) this.disablePending = true
      return { status: 'not-saved' }
    }
  }

  async handle(body: string, access: SettingsAccess): Promise<PairingV1HttpResponse> {
    const canDeliver = () => !this.closed && access.isCurrent()
    if (!canDeliver()) return empty(401)
    const request = Buffer.byteLength(body) <= RECOMMENDATION_SETTINGS_MAX_BYTES ? parseFeatureSettingsRequest(body) : undefined
    if (!request) return empty(400)
    try {
      const { db, profileKey } = await this.store()
      if (!canDeliver()) return empty(401)
      const scope = createHash('sha256').update(JSON.stringify(['expert-settings', profileKey, access.ownerScope])).digest('hex')
      if (request.action !== 'get' && request.scope !== scope) return empty(401)
      const update = request.action === 'set' ? this.change(db, scope, request) : undefined
      const payload = readTransaction(db, () => {
        const settings = this.settings(db)
        const receipt = request.action === 'get' ? undefined
          : { ...(update ?? this.change(db, scope, request)), operationId: request.operationId }
        const recentDesktopOperationId = request.action === 'get' && access.desktopRecovery
          ? db.prepare('SELECT operationId FROM expert_setting_change WHERE owner=? ORDER BY rowid DESC LIMIT 1').get(scope)?.operationId
          : undefined
        return { protocolVersion: 1, scope, settings, ...(receipt ? { receipt } : {}),
          ...(typeof recentDesktopOperationId === 'string' ? { recentDesktopOperationId } : {}) }
      })
      return canDeliver() ? { status: 200, contentType: 'application/json', body: JSON.stringify(payload), canDeliver } : empty(401)
    } catch { return empty(canDeliver() ? 503 : 401) }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.database?.close()
  }
}
