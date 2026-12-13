import { statfsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { writeTransaction } from './private-sqlite.js'

// Neither protocol has a replay horizon. Bound the rate of new identities, not
// their lifetime count. One shared bucket per kind per profile database, even
// across phone re-pairing, process restarts and concurrent connections.
export function initializeLedgerGrowth(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS feature_ledger_growth (
    kind TEXT PRIMARY KEY CHECK(kind IN ('setting','enable','turn')), nextMs INTEGER NOT NULL
  ) STRICT`)
}

export class LedgerPressure extends Error {}

function requireLedgerSpace(db: DatabaseSync): void {
  const path = db.location()
  if (!path) return
  let volume
  try {
    volume = statfsSync(path, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && ['EIO', 'EBUSY', 'EAGAIN', 'EINTR', 'ETIMEDOUT'].includes(code)) {
      throw new LedgerPressure('feature_volume_unavailable', { cause: error })
    }
    throw error
  }
  // Leave headroom for disabling, settling in-flight operations and SQLite journals.
  if (volume.bavail * volume.bsize < 64n * 1024n * 1024n) throw new LedgerPressure('feature_volume_low')
}

/** Indexes accelerate existing queries. Try missing indexes once per open. */
export function installLedgerIndexes(db: DatabaseSync, indexes: Readonly<Record<string, string>>): void {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?")
  const missing = Object.entries(indexes).filter(([name]) => !exists.get(name))
  if (!missing.length) return
  try {
    requireLedgerSpace(db)
    writeTransaction(db, () => {
      for (const [name, definition] of missing) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`)
    })
  } catch (error) {
    // Only known capacity failures may leave the legacy queries in use.
    if (!(error instanceof LedgerPressure) && (error as { errcode?: number }).errcode !== 13) throw error
  }
}

/** Called inside the same IMMEDIATE transaction as the new receipt or turn. */
export function reserveLedgerWrite(db: DatabaseSync, kind: 'setting' | 'enable' | 'turn', now: number): void {
  const interval = kind === 'turn' ? 60_000 : 300_000
  const burst = kind === 'turn' ? 32768 : 4096
  requireLedgerSpace(db)
  // Equivalent to refilling one slot per interval. A backward clock jump
  // cannot create credit. A failed insert rolls the reservation back too.
  if (!Number.isSafeInteger(now + burst * interval)) throw Error('feature_growth_clock')
  // Required only for metered writes. Failure here cannot admit a new identity.
  initializeLedgerGrowth(db)
  const result = db.prepare(`INSERT INTO feature_ledger_growth(kind,nextMs) VALUES(?,?)
    ON CONFLICT(kind) DO UPDATE SET nextMs=max(nextMs,?)+? WHERE nextMs<=?`)
    .run(kind, now + interval, now, interval, now + (burst - 1) * interval)
  if (result.changes !== 1) throw new LedgerPressure('feature_growth_rate')
}

// Conflicts and no-ops cannot exhaust the allowance for real changes. At most
// one unmetered shutdown can follow each enable (plus an initial enabled state).
export function reserveSettingReceipt(db: DatabaseSync, current: boolean, matches: boolean, requested: boolean): void {
  const changes = matches && current !== requested
  if (changes && !requested) return
  reserveLedgerWrite(db, changes ? 'enable' : 'setting', Date.now())
}
