import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { captureRecommendation, type RecommendationDraft } from '../src/recommendation-adoption.js'
import { RecommendationBudget } from '../src/recommendation-budget.js'

const origin = { ownerScope: 'original-binding', workspaceId: 'workspace', sessionId: 'session', turnId: 'first-turn',
  model: 'opaque-model-selection', settingsRevision: 1 }
const suggestion = { id: 'suggestion', origin, text: '可编辑的下一句' }
const target = { origin, viewGeneration: 'window-one', draftRevision: 3, acceptsRecommendation: true }
const newSignal = () => new AbortController().signal
const directory = () => mkdtemp(join(process.env.DSHOS_NEXT_MODULE_TEST_DIR ?? tmpdir(), 'recommendation-'))
const options = { timeZone: 'Asia/Shanghai', assertOwner: () => {}, dailyLimit: 4 }

test('recommendation is display-only and is adopted into the original editing instance at most once', async () => {
  const inserted: string[] = []
  const actions = { captureInsertion: () => ({ draftRev: 3 }),
    insertText(value: string, span: { draftRev: number }) { assert.deepEqual(span, { draftRev: 3 }); inserted.push(value); return true } }
  const adopt = captureRecommendation(suggestion, () => ({ ...target, actions }))!
  assert.equal(inserted.length, 0)
  const [a, b] = await Promise.all([adopt(async () => true, newSignal()), adopt(async () => true, newSignal())])
  assert.deepEqual([a, b], [true, false])
  assert.deepEqual(inserted, [suggestion.text])
})

test('late online confirmation cannot overwrite a different editor, session, view, revision or unavailable input state', async () => {
  let writes = 0
  const actions = { captureInsertion: () => 3, insertText() { writes++; return true } }
  const initial: RecommendationDraft<number> = { ...target, actions }
  const changes = [{ ...initial, actions: { ...actions } }, { ...initial, origin: { ...origin, sessionId: 'other' } },
    { ...initial, origin: { ...origin, ownerScope: 'another-owner' } }, { ...initial, origin: { ...origin, model: 'another-model' } },
    { ...initial, origin: { ...origin, settingsRevision: 2 } }, { ...initial, viewGeneration: 'window-two' },
    { ...initial, draftRevision: 4 }, { ...initial, acceptsRecommendation: false }]
  for (const changed of changes) {
    let state = initial
    const adopt = captureRecommendation(suggestion, () => state)!
    assert.equal(await adopt(async () => { state = changed; return true }, newSignal()), false)
  }
  const abort = new AbortController()
  const adopt = captureRecommendation(suggestion, () => initial)!
  assert.equal(await adopt(async () => { abort.abort(); return true }, abort.signal), false)
  assert.equal(await adopt(async () => false, newSignal()), false)
  assert.equal(writes, 0)
})

test('disable before official stream start prevents admission and a revision or model switch cannot retry the same turn', async t => {
  const budget = await RecommendationBudget.open(await directory(), options)
  t.after(() => budget.close())
  assert.deepEqual(budget.settings(), { enabled: false, revision: 0 })
  assert.equal(budget.setEnabled(0, true), 'saved')
  const attempt = budget.prepare(origin)!
  assert.ok(attempt)
  assert.equal(budget.setEnabled(1, false), 'saved')
  assert.equal(budget.start(attempt, origin), false)
  budget.end(attempt, 'cancelled')
  assert.equal(budget.setEnabled(2, true), 'saved')
  assert.equal(budget.prepare({ ...origin, model: 'new-model', settingsRevision: 3 }), undefined)
})

test('an unresolved official stream keeps its attempt on restart and allows a new turn after the interval', async t => {
  const path = await directory()
  let elapsed = 100_000
  const clock = { ...options, uptimeMs: () => elapsed }
  const first = await RecommendationBudget.open(path, clock)
  assert.equal(first.setEnabled(0, true), 'saved')
  const attempt = first.prepare(origin)!
  assert.ok(first.start(attempt, origin))
  first.close()
  const following = await RecommendationBudget.open(path, clock)
  t.after(() => following.close())
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const row = db.prepare('SELECT endReason,remote,startedAt FROM recommendation_local_attempt WHERE id=?').get(attempt.id)
  assert.equal(row?.endReason, 'restart')
  assert.equal(row?.remote, 'unknown')
  assert.equal(typeof row?.startedAt, 'number')
  const newer = { ...origin, turnId: 'next-turn', ownerScope: 'other-binding' }
  assert.equal(following.prepare(newer), undefined)
  elapsed += 60_000
  assert.equal(following.prepare(origin), undefined)
  assert.equal(following.prepare(newer), undefined)
  assert.ok(following.prepare({ ...newer, turnId: 'next-live-turn' }))
})

test('unstarted preparation keeps dedupe without spending quota, including after restart', async t => {
  const path = await directory()
  const limited = { ...options, dailyLimit: 1 }
  const first = await RecommendationBudget.open(path, limited)
  first.setEnabled(0, true)
  const prepared = first.prepare(origin)!
  first.close()
  const restored = await RecommendationBudget.open(path, limited)
  t.after(() => restored.close())
  const other = { ...origin, ownerScope: 'other-binding', turnId: 'other-turn' }
  assert.equal(restored.start(prepared, origin), false)
  assert.equal(restored.prepare(origin), undefined)
  assert.ok(restored.start(restored.prepare(other)!, other))
  assert.equal(restored.limitReached(), true)
})

test('a failed durable disable blocks official stream start in this process and reports the unsaved setting', async t => {
  const path = await directory()
  const first = await RecommendationBudget.open(path, options)
  first.setEnabled(0, true)
  const attempt = first.prepare(origin)!
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'))
  db.exec("CREATE TRIGGER fault BEFORE UPDATE OF enabled ON recommendation_settings WHEN NEW.enabled=0 BEGIN SELECT RAISE(FAIL, 'fixture write failure'); END;")
  db.close()
  assert.equal(first.setEnabled(1, false), 'not-saved')
  assert.equal(first.start(attempt, origin), false)
  first.end(attempt, 'cancelled')
  assert.equal(first.prepare({ ...origin, turnId: 'another-turn' }), undefined)
  first.close()
  const reopened = await RecommendationBudget.open(path, options)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.settings(), { enabled: true, revision: 1 })
  assert.ok(reopened.prepare({ ...origin, turnId: 'new-turn' }))
})

test('failed obsolete closes leave the current recommendation state alone', async t => {
  const path = await directory()
  const budget = await RecommendationBudget.open(path, options)
  t.after(() => budget.close())
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'))
  t.after(() => db.close())
  const newId = () => randomBytes(16).toString('base64url')
  const close = { operationId: newId(), expectedRevision: 1, enabled: false }
  const write = (change: typeof close) => budget.updateSettingWithSnapshot(origin.ownerScope, change)
  assert.equal(write({ operationId: newId(), expectedRevision: 0, enabled: true }).receipt.status, 'saved')
  assert.equal(write(close).receipt.status, 'saved')
  assert.equal(budget.setEnabled(2, true), 'saved')
  assert.deepEqual(write(close), {
    receipt: { status: 'saved', settings: { enabled: false, revision: 2 } },
    settings: { enabled: true, revision: 3 }, applied: false,
  })
  assert.equal(write({ ...close, expectedRevision: 3 }).receipt.status, 'operation-conflict')
  assert.equal(budget.isEnabled(), true)

  db.prepare("INSERT OR REPLACE INTO feature_ledger_growth VALUES('setting',?)").run(Date.now() + 4096 * 300000)
  const obsolete = { ...close, operationId: newId() }
  const notSaved = { receipt: { status: 'not-saved' }, applied: false }
  assert.deepEqual(write(obsolete), notSaved)
  assert.equal(budget.settingReceipt(origin.ownerScope, obsolete.operationId).status, 'unknown')
  assert.equal(budget.isEnabled(), true)

  db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON recommendation_setting_change BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  const active = { ...close, expectedRevision: 3, operationId: newId() }
  assert.deepEqual(write(active), { ...notSaved, pauseHost: true })
  assert.deepEqual(budget.settings(), { enabled: true, revision: 3 })
  assert.equal(budget.isEnabled(), false)
  assert.deepEqual(write(obsolete), notSaved)
  assert.equal(write(close).receipt.status, 'saved')
  assert.equal(budget.isEnabled(), false)
})

test('fifty daily starts survive cancellation and an open ledger rejects a large forward wall-clock jump', async t => {
  const path = await directory()
  const anchor = Date.parse('2026-11-16T04:00:00Z')
  let elapsed = 12_000, wall = anchor
  const clock = { ...options, dailyLimit: 50, now: () => wall, uptimeMs: () => elapsed }
  const ledger = await RecommendationBudget.open(path, clock)
  t.after(() => ledger.close())
  assert.equal(ledger.setEnabled(0, true), 'saved')
  for (let index = 0; index < 50; index++) {
    const turn = { ...origin, turnId: `turn-${index}` }
    const attempt = ledger.prepare(turn)!
    assert.ok(ledger.start(attempt, turn))
    ledger.end(attempt, index % 2 ? 'timeout' : 'cancelled')
    elapsed += 59_999
    wall += 59_999
    assert.equal(ledger.prepare({ ...turn, turnId: `early-${index}` }), undefined)
    elapsed++
    wall++
  }
  assert.equal(ledger.limitReached(), true)
  wall = Date.parse('2036-11-16T04:00:00Z')
  assert.equal(ledger.limitReached(), true)
  assert.equal(ledger.prepare({ ...origin, turnId: 'forward-edit' }), undefined)
  elapsed += 86_400_000
  wall = Date.parse('2020-11-16T04:00:00Z')
  assert.equal(ledger.limitReached(), true)
  wall = anchor + elapsed - 12_000
  assert.equal(ledger.limitReached(), false)
  const tomorrow = { ...origin, turnId: 'next-natural-day' }
  assert.ok(ledger.start(ledger.prepare(tomorrow)!, tomorrow))
})

test('a normal next-day reopen uses the saved time zone even when the new uptime overlaps the old boot', async t => {
  const path = await directory()
  let wall = Date.parse('2026-11-17T15:00:00Z'), elapsed = 7_200_000
  const clock = { ...options, dailyLimit: 1, now: () => wall, uptimeMs: () => elapsed }
  const before = await RecommendationBudget.open(path, clock)
  assert.equal(before.setEnabled(0, true), 'saved')
  const attempt = before.prepare(origin)!
  assert.ok(before.start(attempt, origin))
  before.end(attempt, 'cancelled')
  assert.equal(before.limitReached(), true)
  before.close()

  wall = Date.parse('2026-11-17T18:30:00Z')
  elapsed += 120_000
  const after = await RecommendationBudget.open(path, { ...clock, timeZone: 'UTC' })
  t.after(() => after.close())
  assert.equal(after.limitReached(), false)
  assert.equal(after.prepare(origin), undefined)
  const nextDay = { ...origin, turnId: 'calendar-overlap' }
  const next = after.prepare(nextDay)!
  assert.ok(after.start(next, nextDay))
  after.end(next, 'complete', true)
  const db = new DatabaseSync(join(path, 'recommendation-budget-v1.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const daily = db.prepare("SELECT day FROM recommendation_attempt WHERE phase IN ('started','terminal') ORDER BY rowid").all()
  assert.deepEqual(daily.map(row => row.day), ['2026-11-17', '2026-11-18'])
  assert.equal(after.limitReached(), true)
})

test('local midnight and a reboot do not shorten the persisted sixty-second interval', async t => {
  const path = await directory()
  let wall = Date.parse('2026-11-17T15:59:50Z'), elapsed = 600_000
  const clock = { ...options, dailyLimit: 1, now: () => wall, uptimeMs: () => elapsed }
  const before = await RecommendationBudget.open(path, clock)
  assert.equal(before.setEnabled(0, true), 'saved')
  const attempt = before.prepare(origin)!
  assert.ok(before.start(attempt, origin))
  before.end(attempt, 'timeout')
  wall += 10_000
  elapsed += 10_000
  assert.equal(before.limitReached(), false)
  assert.equal(before.prepare({ ...origin, turnId: 'just-after-midnight' }), undefined)
  before.close()

  elapsed = 0
  const after = await RecommendationBudget.open(path, clock)
  t.after(() => after.close())
  elapsed = 49_999
  wall += 49_999
  assert.equal(after.prepare({ ...origin, turnId: 'before-sixty' }), undefined)
  elapsed++
  wall++
  const fresh = { ...origin, turnId: 'at-sixty' }
  const next = after.prepare(fresh)!
  assert.ok(after.start(next, fresh))
})

test('a date rollback before and after reopening keeps the last spent calendar bucket', async t => {
  const path = await directory()
  let wall = Date.parse('2026-11-18T03:00:00Z'), elapsed = 600_000
  const clock = { ...options, dailyLimit: 1, now: () => wall, uptimeMs: () => elapsed }
  const before = await RecommendationBudget.open(path, clock)
  assert.equal(before.setEnabled(0, true), 'saved')
  const original = before.prepare(origin)!
  assert.ok(before.start(original, origin))
  before.end(original, 'cancelled')
  wall -= 86_400_000
  elapsed += 60_000
  assert.equal(before.limitReached(), true)
  assert.equal(before.prepare({ ...origin, turnId: 'rollback' }), undefined)
  before.close()

  const after = await RecommendationBudget.open(path, clock)
  t.after(() => after.close())
  assert.equal(after.limitReached(), true)
  assert.equal(after.prepare({ ...origin, turnId: 'rollback-reopened' }), undefined)
  assert.equal(after.prepare(origin), undefined)
})
