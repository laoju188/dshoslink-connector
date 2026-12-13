import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registrationPath } from './dsh-registration-storage.js'

function privateDatabasePath(directory: string, filename: string): string {
  if (!/^[a-z][a-z0-9-]+-v1\.sqlite$/.test(filename)) throw Error('private_database_filename')
  return join(directory, filename)
}

export function writeTransaction<T>(db: DatabaseSync, work: () => T): T {
  return transaction(db, 'BEGIN IMMEDIATE', work)
}

/** Keep related reads on one snapshot without taking a write reservation. */
export function readTransaction<T>(db: DatabaseSync, work: () => T): T {
  return db.isTransaction ? work() : transaction(db, 'BEGIN', work)
}

function transaction<T>(db: DatabaseSync, begin: 'BEGIN' | 'BEGIN IMMEDIATE', work: () => T): T {
  db.exec(begin)
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* SQLite can already have rolled back a failed commit. */ }
    throw error
  }
}

/** Read an existing ledger without creating, migrating, or repairing it. */
export async function readPrivateDatabase(directory: string, filename: string, version: number): Promise<DatabaseSync> {
  const path = privateDatabasePath(directory, filename)
  await registrationPath(path)
  const file = await lstat(path)
  if (!file.isFile() || file.nlink !== 1) throw Error('private_database_file')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250;')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== version) throw Error('private_database_version')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Open a versioned database inside a caller-owned application directory. */
export async function openPrivateDatabase(directory: string, filename: string, schema: string,
  ...migrations: string[]): Promise<DatabaseSync> {
  return openDatabase(directory, filename, schema, migrations)
}

const settingLayouts = {
  recommendation: { filename: 'recommendation-budget-v1.sqlite', settings: 'recommendation_settings',
    guarded: 'link_rec_pref',
    receipts: 'recommendation_setting_change', version: 2 },
  expert: { filename: 'expert-settings-v1.sqlite', settings: 'expert_preference',
    guarded: 'link_expert_pref',
    receipts: 'expert_setting_change', version: 1 },
} as const
type FeatureSetting = keyof typeof settingLayouts
type SettingLayout = (typeof settingLayouts)[FeatureSetting]
const rollbackGuard = 0x4c4e0000
const oldReceiptLimit = 4096

function settingTable(db: DatabaseSync, layout: SettingLayout, version: unknown, acceptingOldGuard = false): string {
  const guarded = version === rollbackGuard + layout.version
  if (version !== layout.version && !guarded) throw Error('private_database_version')
  const objects = db.prepare(`SELECT name,type FROM sqlite_schema
    WHERE type IN ('table','view') AND name COLLATE NOCASE IN (?,?)`).all(layout.settings, layout.guarded)
  const object = objects[0]
  if (objects.length !== 1 || object?.type !== 'table' ||
      (guarded ? object.name !== layout.guarded && !(acceptingOldGuard && object.name === layout.settings)
        : object.name !== layout.settings)) throw Error('feature_settings_layout')
  return object.name as string
}

/** Use the only settings table the current on-disk version permits. */
export function featureSettingTable(db: DatabaseSync, feature: FeatureSetting): string {
  return settingTable(db, settingLayouts[feature], db.prepare('PRAGMA user_version').get()?.user_version)
}

function atLegacyLimit(db: DatabaseSync, layout: SettingLayout): boolean {
  const table = layout.receipts
  // Two rowid seeks rule out ordinary small ledgers. Check the exact number
  // at the boundary, even when previous rowids have gaps.
  const possible = db.prepare(`SELECT (
    (SELECT rowid FROM ${table} ORDER BY rowid DESC LIMIT 1) -
    (SELECT rowid FROM ${table} ORDER BY rowid LIMIT 1)
  ) >= ? AS possible`).get(oldReceiptLimit - 1)?.possible
  return possible === 1 && !!db.prepare(`SELECT 1 FROM ${table} LIMIT 1 OFFSET ?`).get(oldReceiptLimit - 1)
}

export function openFeatureSettingDatabase(directory: string, feature: FeatureSetting, schema: string,
  ...migrations: string[]): Promise<DatabaseSync> {
  const layout = settingLayouts[feature]
  if (layout.version !== migrations.length + 1) throw Error('feature_settings_layout')
  return openDatabase(directory, layout.filename, schema, migrations, layout)
}

/** Seal an existing setting ledger on plugin startup, before serving settings. */
export async function protectExistingFeatureSetting(directory: string, feature: FeatureSetting): Promise<void> {
  const layout = settingLayouts[feature]
  const path = privateDatabasePath(directory, layout.filename)
  const exists = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!exists) return
  const db = await openDatabase(directory, layout.filename, '', [], layout, true)
  db.close()
}

/** Called in the preference/receipt transaction, after both writes. */
export function protectFeatureSetting(db: DatabaseSync, feature: FeatureSetting, enabled: boolean): void {
  const layout = settingLayouts[feature]
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  const blocked = rollbackGuard + layout.version
  settingTable(db, layout, version)
  if (version === blocked && !enabled) {
    db.exec(`ALTER TABLE ${layout.guarded} RENAME TO ${layout.settings}`)
    writeSettingVersion(db, layout.version)
  }
  if (version === layout.version && enabled && atLegacyLimit(db, layout)) guardSettingTable(db, layout)
}

function guardSettingTable(db: DatabaseSync, layout: SettingLayout): void {
  // A schema change also invalidates prepared SQLite statements on an already
  // open legacy connection. Its supported SQL must fail on the next access.
  db.exec(`ALTER TABLE ${layout.settings} RENAME TO ${layout.guarded}`)
  writeSettingVersion(db, rollbackGuard + layout.version)
}

function writeSettingVersion(db: DatabaseSync, version: number): void {
  db.exec('PRAGMA user_version=' + version)
  if (db.prepare('PRAGMA user_version').get()?.user_version !== version) throw Error('feature_settings_unconfirmed')
}

async function openDatabase(directory: string, filename: string, schema: string,
  migrations: string[], setting?: SettingLayout, existingSettingOnly = false): Promise<DatabaseSync> {
  const path = privateDatabasePath(directory, filename)
  await registrationPath(directory)
  if (!(await lstat(directory)).isDirectory()) throw Error('private_database_directory')
  const existing = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (existing !== undefined) {
    await registrationPath(path)
    if (!existing.isFile() || existing.nlink !== 1) throw Error('private_database_file')
  } else if (existingSettingOnly) throw Error('feature_settings_file_changed')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
    writeTransaction(db, () => {
      let version = db.prepare('PRAGMA user_version').get()!.user_version
      if (version === 0 && existing === undefined) {
        db.exec(schema + ' PRAGMA user_version=1;')
        version = 1
      }
      for (const [index, migration] of migrations.entries()) {
        if (version !== index + 1) continue
        version = index + 2
        db.exec(migration + ' PRAGMA user_version=' + version + ';')
      }
      if (setting) {
        // v1 recommendation files never had a settings receipt table. Their
        // normal migration stays with the owner-checked settings opener.
        if (existingSettingOnly && setting.version === 2 && version === 1) return
        const blocked = rollbackGuard + setting.version
        const table = settingTable(db, setting, version, true)
        const preference = db.prepare(`SELECT enabled,revision FROM ${table} WHERE id=1`).get()
        db.prepare(`SELECT owner,operationId,expectedRevision,requested,status,enabled,revision FROM ${setting.receipts} LIMIT 0`)
        // A crash before the budget's first initialization can leave a v2
        // recommendation file with a schema and no activity. Preserve its
        // original time zone and quota initialization path.
        if (!preference && version === 2 && !db.prepare(`SELECT 1 FROM ${setting.receipts} LIMIT 1`).get() &&
            !db.prepare('SELECT 1 FROM recommendation_attempt LIMIT 1').get()) return
        if (!preference || (preference.enabled !== 0 && preference.enabled !== 1) ||
            !Number.isSafeInteger(preference.revision) || Number(preference.revision) < 0) throw Error('feature_settings_layout')
        if (version === blocked) {
          if (preference.enabled !== 1 || !atLegacyLimit(db, setting)) throw Error('feature_settings_layout')
          if (table === setting.settings) guardSettingTable(db, setting)
        } else if (preference.enabled === 1 && atLegacyLimit(db, setting)) guardSettingTable(db, setting)
      } else if (version !== migrations.length + 1) throw Error('private_database_version')
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
