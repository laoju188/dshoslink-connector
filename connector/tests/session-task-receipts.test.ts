import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SessionTaskContract, type SessionTaskMethod } from '../src/session-task-contract.js'
import { SessionTaskReceipts, taskDigest, type SessionTaskInput } from '../src/session-task-receipts.js'

const directory = () => mkdtemp(join(process.env.DSHOS_NEXT_MODULE_TEST_DIR ?? tmpdir(), 'task-receipts-'))
const operation = (id = 1) => Buffer.alloc(16, id).toString('base64url')
const allowed = () => true
const scope = { accountBindingId: 'account', computerId: 'computer', bindingId: 'pairing', workspaceId: 'workspace', parentSessionId: 'parent' }
const input: SessionTaskInput = { operationId: operation(), kind: 'role', inputDigest: taskDigest('role version 1'), text: 'Example task.' }

test('pending intent is claimed across database connections before dispatch; replay never starts a second task', async t => {
  const path = await directory()
  const first = await SessionTaskReceipts.open(path)
  const second = await SessionTaskReceipts.open(path)
  t.after(() => { first.close(); second.close() })
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let id: string | undefined
  let starts = 0
  const firstStart = first.submit(scope, input, allowed, async (intent, confirm) => {
    starts++
    id = intent.childId
    await pending
    confirm('host-message')
    throw Error('emulated dropped receipt')
  })
  const mustNotStart = async () => { starts++; throw Error('unexpected dispatch') }
  assert.ok(id)
  assert.deepEqual(await second.query(scope, 'role', input.operationId, allowed), { status: 'unknown' })
  assert.deepEqual(await second.submit(scope, input, allowed, mustNotStart), { status: 'unknown' })
  assert.deepEqual(await second.submit(scope, { ...input, operationId: operation(2) }, allowed, mustNotStart), { status: 'unknown' })
  assert.deepEqual(await second.submit(scope, { ...input, text: 'Conflicting text' }, allowed, mustNotStart), { status: 'conflict' })
  release()
  const receipt = { status: 'accepted', childId: id, messageId: 'host-message' }
  assert.deepEqual(await firstStart, receipt)
  assert.deepEqual(await second.submit(scope, input, allowed, mustNotStart), receipt)
  assert.equal(starts, 1)
})

test('restart and an unavailable ledger preserve unknown without replay; verified receipts stay scoped', async t => {
  const path = await directory()
  const first = await SessionTaskReceipts.open(path)
  const confirmedScope = { ...scope, parentSessionId: 'confirmed-parent' }
  const confirmed = { ...input, operationId: operation(3) }
  let accepted
  try {
    assert.deepEqual(await first.submit(scope, input, allowed, async () => {}), { status: 'unknown' })
    accepted = await first.submit(confirmedScope, confirmed, allowed, async (_intent, confirm) => confirm('guarded-message'))
    assert.equal(accepted.status, 'accepted')
  } finally {
    first.close()
  }
  assert.deepEqual(await first.query(confirmedScope, 'role', confirmed.operationId, allowed), { status: 'unknown' })
  const second = await SessionTaskReceipts.open(path)
  t.after(() => second.close())
  assert.deepEqual(await second.query(scope, 'role', input.operationId, allowed), { status: 'unknown' })
  let starts = 0
  const launch = async () => { starts++ }
  assert.deepEqual(await second.submit(scope, input, allowed, launch), { status: 'unknown' })
  assert.deepEqual(await second.submit(scope, { ...input, operationId: operation(2) }, allowed, launch), { status: 'unknown' })
  assert.equal(starts, 0)
  assert.deepEqual(await second.query(confirmedScope, 'role', confirmed.operationId, allowed), accepted)
  assert.deepEqual(await second.query(confirmedScope, 'artifact', confirmed.operationId, allowed), { status: 'unknown' })
  for (const foreign of [{ ...confirmedScope, parentSessionId: 'other' }, { ...confirmedScope, workspaceId: 'other' },
    { ...confirmedScope, bindingId: 'other' }, { ...confirmedScope, accountBindingId: 'other' }, { ...confirmedScope, computerId: 'other' }]) {
    assert.deepEqual(await second.query(foreign, 'role', confirmed.operationId, allowed), { status: 'unknown' })
  }
})

test('a definitive refusal before dispatch stays not accepted while a failed or partial lookup stays unknown', async t => {
  const store = await SessionTaskReceipts.open(await directory())
  t.after(() => store.close())
  assert.deepEqual(await store.submit(scope, input, allowed), { status: 'unavailable' })
  assert.deepEqual(await store.submit(scope, input, allowed, async () => 'not-accepted'), { status: 'not-accepted' })
  assert.deepEqual(await store.query(scope, 'role', input.operationId, allowed), { status: 'not-accepted' })
  assert.deepEqual(await store.query(scope, 'role', operation(2), allowed), { status: 'unknown' })
})

test('cold recovery needs the original host message and current authorization after the read', async t => {
  const path = await directory()
  const warm = await SessionTaskReceipts.open(path)
  let childId = ''
  try {
    const dropped = await warm.submit(scope, input, allowed, async (intent, _confirm, _current, _hold, witness) => {
      childId = intent.childId
      witness(123, 'original-message')
      throw Error('fixture stopped before confirmation')
    })
    assert.deepEqual(dropped, { status: 'unknown' })
  } finally {
    warm.close()
  }
  let authorized = true
  let revokeDuringRead = false
  let hostMessage = 'different-message'
  const cold = await SessionTaskReceipts.open(path, async (intent, parentCreatedAt) => {
    assert.equal(intent.childId, childId)
    assert.equal(parentCreatedAt, 123)
    if (revokeDuringRead) authorized = false
    return hostMessage
  })
  t.after(() => cold.close())
  const current = () => authorized
  const query = () => cold.query(scope, 'role', input.operationId, current)
  assert.deepEqual(await query(), { status: 'unknown' })
  hostMessage = 'original-message'
  revokeDuringRead = true
  assert.deepEqual(await query(), { status: 'unauthorized' })
  revokeDuringRead = false
  authorized = true
  const accepted = { status: 'accepted', childId, messageId: hostMessage }
  assert.deepEqual(await query(), accepted)
  assert.deepEqual(await cold.submit(scope, input, current, async () => {
    assert.fail('must not start the original operation again')
  }), accepted)
})

test('authorization loss before live confirmation cannot create a durable positive receipt', async t => {
  const store = await SessionTaskReceipts.open(await directory())
  t.after(() => store.close())
  let current = true
  let guardRefused = false
  const changed = await store.submit(scope, input, () => current, async (_intent, confirm) => {
    current = false
    assert.throws(() => confirm('late-message'), /access_changed/)
    guardRefused = true
  })
  assert.deepEqual(changed, { status: 'unauthorized' })
  assert.equal(guardRefused, true)
  assert.deepEqual(await store.query(scope, 'role', input.operationId, allowed), { status: 'unknown' })
})

test('C01 offers bounded independent capabilities using current authorized access, with strict flat requests', async t => {
  const store = await SessionTaskReceipts.open(await directory())
  t.after(() => store.close())
  const enabled = new Set<SessionTaskMethod>(['roles.submit', 'roles.query'])
  let current = true
  let starts = 0
  const contract = new SessionTaskContract(store, () => ({
    scope, isCurrent: () => current, supported: method => enabled.has(method),
    async prepare(request) {
      assert.equal(request.targetId, 'role')
      return { inputDigest: taskDigest(request.expectedVersion), async start(_intent, confirm) { starts++; confirm('host-message') } }
    },
  }))
  const target = { protocolVersion: 1, workspaceId: scope.workspaceId, sessionId: scope.parentSessionId, operationId: input.operationId }
  const create = { ...target, method: 'roles.submit', targetId: 'role', expectedVersion: 'v1', text: input.text }
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value))
  assert.deepEqual(contract.capabilities('workspace', 'parent'), { 'roles.submit': 1, 'roles.query': 1 })
  for (const invalid of [encode({ ...create, owner: 'forged' }), encode({ ...create, text: { text: input.text } }),
    Buffer.from(JSON.stringify(create).replace('{', '{"method":"roles.submit","\\u006dethod":"roles.submit",')),
    encode({ ...create, method: 'unknown.method' }), Buffer.alloc(70 * 1024)]) {
    assert.deepEqual(await contract.handle(invalid), { status: 'invalid' })
  }
  assert.equal(starts, 0)
  assert.deepEqual(await contract.handle(encode({ ...create, sessionId: 'other' })), { status: 'unauthorized' })
  const accepted = await contract.handle(encode(create))
  assert.equal(accepted.status, 'accepted')
  enabled.delete('roles.submit')
  assert.deepEqual(await contract.handle(encode(create)), { status: 'unavailable' })
  assert.deepEqual(await contract.handle(encode({ ...target, method: 'roles.query' })), accepted)
  assert.deepEqual(await contract.handle(encode({ ...target, method: 'artifacts.query' })), { status: 'unavailable' })
  current = false
  assert.deepEqual(contract.capabilities('workspace', 'parent'), {})
  assert.deepEqual(await contract.handle(encode({ ...target, method: 'roles.query' })), { status: 'unauthorized' })
  assert.equal(starts, 1)
})

test('C01 a rebound account during async preparation cannot inherit the old operation', async t => {
  const store = await SessionTaskReceipts.open(await directory())
  t.after(() => store.close())
  const mutableScope = { ...scope }
  const contract = new SessionTaskContract(store, () => ({
    scope: mutableScope, isCurrent: allowed, supported: allowed,
    async prepare() {
      mutableScope.accountBindingId = 'different-account'
      return { inputDigest: input.inputDigest, async start() { assert.fail('must not dispatch') } }
    },
  }))
  const maySend = Buffer.from(JSON.stringify({ protocolVersion: 1, workspaceId: scope.workspaceId,
    sessionId: scope.parentSessionId, operationId: input.operationId, method: 'roles.submit', targetId: 'role',
    expectedVersion: 'v1', text: input.text }))
  assert.deepEqual(await contract.handle(maySend), { status: 'unauthorized' })
  assert.deepEqual(await store.query(scope, 'role', input.operationId, allowed), { status: 'unknown' })
})

test('v1 resolves exact repeats before preparation and preserves the refused operation on restart', async t => {
  const path = await directory()
  const store = await SessionTaskReceipts.open(path)
  let prepares = 0, starts = 0, canPrepare = true
  let release!: () => void
  let entered!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const target = { ...scope, workspaceId: '' }
  const contract = new SessionTaskContract(store, () => ({
    scope: target, isCurrent: allowed, supported: allowed,
    async prepare() {
      prepares++
      if (!canPrepare) return
      return { inputDigest: taskDigest('model-first'), async start(_intent, confirm, _current, _hold, witness) {
        starts++
        entered()
        await pending
        witness(100, 'host-message')
        confirm('host-message')
      } }
    },
  }))
  const submit = { protocolVersion: 1, method: 'roles.submit', workspaceId: '', sessionId: scope.parentSessionId,
    operationId: input.operationId, targetId: 'role', expectedVersion: '1', text: '原稿' }
  const wire = (value: unknown) => Buffer.from(JSON.stringify(value))
  const first = contract.handle(wire(submit))
  await started
  const blocked = { ...submit, operationId: operation(2) }
  assert.deepEqual(await contract.handle(wire(blocked)), { status: 'not-accepted' })
  assert.deepEqual(await contract.handle(wire(submit)), { status: 'unknown' })
  release()
  const receipt = await first
  assert.equal(receipt.status, 'accepted')
  canPrepare = false
  assert.deepEqual(await contract.handle(wire(submit)), receipt)
  assert.deepEqual(await contract.handle(wire({ ...submit, text: '改过' })), { status: 'conflict' })
  assert.deepEqual(await contract.handle(wire(blocked)), { status: 'not-accepted' })
  assert.equal(prepares, 2)
  assert.equal(starts, 1)
  store.close()
  const reopened = await SessionTaskReceipts.open(path)
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.query(target, 'role', operation(2), allowed, 100), { status: 'not-accepted' })
  assert.deepEqual(await reopened.query(target, 'role', input.operationId, allowed, 101), { status: 'unknown' })
  assert.deepEqual(await reopened.query(target, 'role', input.operationId, allowed, 100), receipt)
})
