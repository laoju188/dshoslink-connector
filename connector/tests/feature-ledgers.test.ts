import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ProfileExpertSettings } from '../src/expert-settings.js'
import { ProfileRecommendationSettings } from '../src/recommendation-settings.js'
import { RecommendationBudget } from '../src/recommendation-budget.js'
import { RecommendationFlow } from '../src/recommendation-flow.js'
import { initializeLedgerGrowth, LedgerPressure, reserveLedgerWrite } from '../src/feature-ledger-growth.js'

const directory = () => mkdtemp(join(process.env.DSHOS_NEXT_MODULE_TEST_DIR ?? tmpdir(), 'feature-ledgers-'))
const id = () => randomBytes(16).toString('base64url')
const desktop = { ownerScope: 'desktop', desktopRecovery: true, isCurrent: () => true }
const phone = { ownerScope: 'phone', desktopRecovery: false, isCurrent: () => true }
const options = { timeZone: 'UTC', assertOwner() {} }
const turn = { ownerScope: 'owner', workspaceId: 'one', sessionId: 'session', turnId: 'new',
  model: 'synthetic', settingsRevision: 1 }

for (const feature of ['recommendation', 'expert']) {
  const expert = feature === 'expert'
  const file = expert ? 'expert-settings-v1.sqlite' : 'recommendation-budget-v1.sqlite'
  const table = feature + '_setting_change'
  const connect = (path: string) => {
    const profile = expert ? new ProfileExpertSettings(path) : new ProfileRecommendationSettings(path)
    const call = async (request: object, access = desktop) => {
      const response = await profile.handle(JSON.stringify({ protocolVersion: 1, ...request }), access)
      assert.equal(response.status, 200)
      return JSON.parse(response.body)
    }
    return { profile, call }
  }

  test(feature + ': receipts across 4096, concurrent scopes, lost replies and restart', async t => {
    const path = await directory()
    const { profile, call } = connect(path)
    t.after(() => profile.close())
    const { scope } = await call({ action: 'get' })
    const mobile = await call({ action: 'get' }, phone)
    const db = new DatabaseSync(join(path, file))
    t.after(() => db.close())
    const add = db.prepare(`INSERT INTO ${table} VALUES(?,?,5,0,'conflict',?,0)`)
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 4094; i++) add.run('a'.repeat(64), id(), Number(expert))
    db.exec('COMMIT')
    const set = (expectedRevision: number, enabled: boolean) =>
      ({ action: 'set', operationId: id(), scope, enabled, expectedRevision })
    const first = set(0, false), second = set(1, true)
    assert.equal((await call(first)).receipt.status, 'saved')
    assert.equal((await call(second)).receipt.status, 'saved')
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 4096)
    const closing = { ...set(2, false), scope: mobile.scope }
    const [saved, conflict] = await Promise.all([call(closing, phone), call(set(2, true))])
    assert.equal(saved.receipt.status, 'saved')
    assert.equal(conflict.receipt.status, 'conflict')
    const confirmed = { enabled: false, revision: 3 }
    assert.deepEqual(conflict.settings, confirmed)
    assert.equal((await call({ ...closing, enabled: true }, phone)).receipt.status, 'operation-conflict')
    const query = { action: 'receipt', scope, operationId: closing.operationId }
    assert.equal((await call(query)).receipt.status, 'unknown')
    assert.equal((await profile.handle(JSON.stringify({ protocolVersion: 1, ...query }), phone)).status, 401)
    assert.equal((await profile.handle(JSON.stringify({ protocolVersion: 1, ...closing }),
      { ...phone, isCurrent: () => false })).status, 401)
    profile.close()
    const again = connect(path)
    t.after(() => again.profile.close())
    const recovered = await again.call({ ...query, scope: mobile.scope }, phone)
    assert.deepEqual(recovered.receipt, saved.receipt)
    assert.deepEqual(recovered.settings, confirmed)
    assert.deepEqual((await again.call(closing, phone)).receipt, saved.receipt)
    const late = await again.call(second)
    assert.equal(late.receipt.settings.revision, 2)
    assert.deepEqual(late.settings, confirmed)
    assert.equal((await again.call({ action: 'get' })).recentDesktopOperationId, conflict.receipt.operationId)
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, expert ? 1 : 2)
  })

  test(feature + ': pressure survives reconnection, cannot block a real close or mint receipts', async t => {
    const path = await directory()
    const { profile, call } = connect(path)
    t.after(() => profile.close())
    const { scope } = await call({ action: 'get' })
    const db = new DatabaseSync(join(path, file))
    t.after(() => db.close())
    const write = (expectedRevision: number, enabled: boolean) =>
      ({ action: 'set', scope, expectedRevision, enabled, operationId: id() })
    initializeLedgerGrowth(db)
    const fill = db.prepare('INSERT OR REPLACE INTO feature_ledger_growth VALUES(?,?)')
    fill.run('setting', Date.now() + 4096 * 300_000)
    const stale = write(100, false)
    assert.equal((await call(stale)).receipt.status, 'not-saved')
    const query = (operationId: string) => ({ action: 'receipt', scope, operationId })
    assert.equal((await call(query(stale.operationId))).receipt.status, 'unknown')
    if (!expert) assert.equal((await call(write(0, true))).receipt.status, 'saved')
    fill.run('enable', Date.now() + 4096 * 300_000)
    const close = write(expert ? 0 : 1, false)
    await call(close) // simulate a reply that never reached its owner
    profile.close()
    const again = connect(path)
    t.after(() => again.profile.close())
    const restored = await again.call(query(close.operationId))
    assert.equal(restored.receipt.status, 'saved')
    assert.equal(restored.settings.enabled, false)
    const rev = restored.settings.revision
    assert.equal((await again.call(write(rev, false))).receipt.status, 'not-saved')
    const enable = write(rev, true)
    assert.equal((await again.call(enable)).receipt.status, 'not-saved')
    assert.equal((await again.call(query(enable.operationId))).receipt.status, 'unknown')
    assert.deepEqual((await again.call(close)).receipt, restored.receipt)
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, expert ? 1 : 2)
  })

  test(feature + ': failed receipt insert rolls back the preference and leaves the operation unknown', async t => {
    const path = await directory()
    const { profile, call } = connect(path)
    t.after(() => profile.close())
    const { scope } = await call({ action: 'get' })
    const db = new DatabaseSync(join(path, file))
    t.after(() => db.close())
    if (!expert) await call({ action: 'set', operationId: id(), scope, enabled: true, expectedRevision: 0 })
    db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`)
    const operationId = id()
    const result = await call({ action: 'set', operationId, scope, enabled: false, expectedRevision: expert ? 0 : 1 })
    assert.equal(result.receipt.status, 'not-saved')
    assert.deepEqual(result.settings, { enabled: true, revision: expert ? 0 : 1 })
    assert.equal((await call({ action: 'receipt', operationId, scope })).receipt.status, 'unknown')
    if (profile instanceof ProfileExpertSettings) assert.equal(await profile.roleRevision(), undefined)
  })

  test(feature + ': an old file at its page limit can read and close without optional indexes or metering tables', async t => {
    const path = await directory()
    const first = connect(path)
    const { scope } = await first.call({ action: 'get' })
    const open = { action: 'set', scope, expectedRevision: 0, enabled: true, operationId: id() }
    assert.equal((await first.call(open)).receipt.status, 'saved')
    first.profile.close()
    const filePath = join(path, file)
    const db = new DatabaseSync(filePath)
    t.after(() => db.close())
    db.exec(`DROP INDEX ${feature}_change_owner; DROP TABLE feature_ledger_growth`)
    if (!expert) db.exec('DROP INDEX recommendation_last_start; DROP INDEX recommendation_open')
    const insert = db.prepare(`INSERT INTO ${table} VALUES(?,?,3,0,'conflict',1,1)`)
    db.exec('BEGIN IMMEDIATE')
    for (let index = 0; index < 4095; index++) insert.run('a'.repeat(64), id())
    db.exec('COMMIT; VACUUM')
    const pages = Number(db.prepare('PRAGMA page_count').get()!.page_count)
    const exec = DatabaseSync.prototype.exec
    let full = 0
    DatabaseSync.prototype.exec = function(sql: string) {
      if (this.location() === filePath && sql.startsWith('PRAGMA busy_timeout=')) {
        exec.call(this, `PRAGMA max_page_count=${pages + 6}`)
      }
      try { return exec.call(this, sql) } catch (error) {
        if (sql.startsWith('CREATE INDEX IF NOT EXISTS') && (error as { errcode?: number }).errcode === 13) full++
        throw error
      }
    }
    const next = connect(path)
    t.after(() => next.profile.close())
    try {
      assert.equal((await next.call({ action: 'get' })).settings.enabled, true)
      const receipt = (operationId: string) => next.call({ action: 'receipt', scope, operationId })
      assert.equal((await receipt(open.operationId)).receipt.status, 'saved')
      const off = { ...open, expectedRevision: 1, enabled: false, operationId: id() }
      assert.equal((await next.call(off)).receipt.status, 'saved')
      assert.deepEqual((await receipt(off.operationId)).settings, { enabled: false, revision: 2 })
      assert.equal(full, 1)
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='feature_ledger_growth'").get(), undefined)
      assert.equal(db.prepare(`SELECT 1 FROM sqlite_schema WHERE name='${feature}_change_owner'`).get(), undefined)
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    } finally {
      DatabaseSync.prototype.exec = exec
    }
  })
}

test('new identity budgets refill independently, never on a backward clock step', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initializeLedgerGrowth(db)
  for (const kind of ['turn', 'setting', 'enable'] as const) {
    const cap = kind === 'turn' ? 32768 : 4096
    const period = kind === 'turn' ? 60_000 : 300_000
    const use = (time: number) => reserveLedgerWrite(db, kind, time)
    for (let i = 0; i < cap; i++) use(100)
    assert.throws(() => use(0), LedgerPressure)
    assert.throws(() => use(99 + period), LedgerPressure)
    use(100 + period)
    assert.throws(() => use(100 + period), LedgerPressure)
  }
})

test('a new turn above 32768 can run, old skips remain spent identities, timeout stays unknown', async t => {
  const path = await directory()
  let time = 0
  const clock = { ...options, now: () => Date.UTC(2026, 0, 1) + time, uptimeMs: () => time }
  const budget = await RecommendationBudget.open(path, clock)
  budget.setEnabled(0, true)
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'))
  t.after(() => db.close())
  const pending = budget.prepare({ ...turn, turnId: 'prepared' })!
  assert.equal(budget.prepare({ ...turn, turnId: 'busy' }), undefined)
  budget.end(pending, 'cancelled')
  db.exec(`BEGIN IMMEDIATE;
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<32766)
    INSERT INTO recommendation_attempt SELECT 'seed'||x, hex(randomblob(32)), '2026-01-01','abandoned' FROM n;
    INSERT INTO recommendation_local_attempt(id,endReason) SELECT id,'skipped' FROM recommendation_attempt WHERE id LIKE 'seed%';
    COMMIT`)
  const first = budget.prepare(turn)!
  assert.ok(budget.start(first, turn))
  budget.end(first, 'timeout')
  assert.equal(budget.prepare({ ...turn, workspaceId: 'two' }), undefined)
  budget.close()
  time += 60_000
  const reopened = await RecommendationBudget.open(path, clock)
  t.after(() => reopened.close())
  for (const turnId of ['prepared', 'busy', 'new']) assert.equal(reopened.prepare({ ...turn, turnId }), undefined)
  assert.equal(reopened.prepare({ ...turn, workspaceId: 'two' }), undefined)
  const other = { ...turn, workspaceId: 'three' }
  const second = reopened.prepare(other)!
  assert.ok(reopened.start(second, other))
  reopened.end(second, 'complete', true)
  time += 86_400_000
  assert.ok(reopened.prepare({ ...turn, turnId: 'next-day' }))
  assert.equal(db.prepare('SELECT remote FROM recommendation_local_attempt WHERE id=?').get(first.id)?.remote, 'unknown')
})

test('storage pressure makes no call, does not poison later turns, and does not replay work', async t => {
  const path = await directory()
  let elapsed = 0
  const start = Date.UTC(2026, 0, 1)
  const budget = await RecommendationBudget.open(path, { ...options, uptimeMs: () => elapsed, now: () => start + elapsed })
  t.after(() => budget.close())
  budget.setEnabled(0, true)
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'))
  t.after(() => db.close())
  initializeLedgerGrowth(db)
  db.prepare("INSERT INTO feature_ledger_growth VALUES('turn',?)").run(start + 32768 * 60_000)
  const flow = new RecommendationFlow(budget)
  let starts = 0
  const run = (origin: typeof turn) => flow.fromCompletedTurn({ origin, userText: 'a', answerText: 'b' }, () => origin,
    async () => async () => { starts++; return { terminal: true, text: 'draft' } })
  await run(turn)
  assert.equal(starts, 0)
  elapsed += 60_000
  const next = { ...turn, turnId: 'later' }
  await run(next)
  assert.equal(starts, 1)
  assert.equal(flow.offer(next)?.text, 'draft')
  assert.equal(db.prepare('SELECT count(*) n FROM recommendation_attempt').get()?.n, 1)
})

test('a temporary statfs failure makes no attempt, then a fresh turn recovers on the same flow', async t => {
  const path = await directory()
  const budget = await RecommendationBudget.open(path, options)
  t.after(() => budget.close())
  assert.equal(budget.setEnabled(0, true), 'saved')
  const stat = fs.statfsSync
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'))
  t.after(() => db.close())
  const flow = new RecommendationFlow(budget)
  let calls = 0
  const send = async (origin: typeof turn) => {
    await flow.fromCompletedTurn({ origin, userText: 'request', answerText: 'reply' }, () => origin,
      async () => async () => { calls++; return { terminal: true, text: 'draft' } })
  }
  try {
    fs.statfsSync = () => { throw Object.assign(Error('fixture I/O failure'), { code: 'EIO' }) }
    syncBuiltinESMExports()
    await send(turn)
    assert.equal(calls, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM recommendation_attempt').get()?.n, 0)
  } finally {
    fs.statfsSync = stat
    syncBuiltinESMExports()
  }
  const next = { ...turn, turnId: 'later' }
  await send(next)
  assert.equal(calls, 1)
  assert.equal(flow.offer(next)?.text, 'draft')
})

test('a second writer invalidates the day count, including legacy starts with no local detail', async t => {
  const path = await directory()
  const budget = await RecommendationBudget.open(path, { ...options, now: () => Date.UTC(2026, 0, 1), dailyLimit: 1 })
  t.after(() => budget.close())
  budget.setEnabled(0, true)
  assert.equal(budget.limitReached(), false)
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'))
  db.exec("INSERT INTO recommendation_attempt VALUES('legacy','key','2026-01-01','terminal')")
  db.close()
  assert.equal(budget.limitReached(), true)
  assert.equal(budget.prepare(turn), undefined)
})
