import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createProfileRoleCatalog, loadRoleCatalog, roleInstruction, searchRoleSummaries } from '../dist/role-catalog.js'
import { SessionTaskReceipts } from '../dist/session-task-receipts.js'
import { SessionTaskContract } from '../dist/session-task-contract.js'
import { prepareOfficialRecommendation } from '../dist/recommendation-model.js'

test('the seven shipped roles are searchable by task and resolve only the selected version', () => {
  const catalog = loadRoleCatalog()
  assert.equal(new Set(catalog.summaries.map(role => role.id)).size, 7)
  for (const [query, name] of [['密钥', '应用密码学顾问'], [' ｔＬＳ ', '应用密码学顾问'], ['改写', '文案编辑']]) {
    assert.equal(searchRoleSummaries(catalog.summaries, query)[0]?.name, name)
  }
  for (const role of catalog.summaries) {
    assert.ok(catalog.resolve(role.id, role.version)?.length)
    assert.equal(catalog.resolve(role.id, 'unknown-version'), undefined)
    assert.equal('instructions' in role, false)
  }
  assert.equal(catalog.resolve('../package', '1'), undefined)
})

const editor = {
  id: 'release-notes-editor', name: '我的更新说明编辑', description: '整理已核实的改动',
  keywords: ['发版说明'], inputHint: '给出目标用户', expectedOutput: '三条简短说明',
  instructions: ['只使用用户提供且已核实的改动。'],
}

test('profile config merges and rereads entries without changing the bundled catalog or writing a default profile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'expert-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'experts.json')
  const load = createProfileRoleCatalog(dir)
  const save = entries => writeFile(path, JSON.stringify({ schemaVersion: 1, experts: entries }))
  const defaults = await load()
  assert.deepEqual(defaults.catalog.summaries, loadRoleCatalog().summaries)
  assert.deepEqual(await readdir(dir), [])
  await save([{ id: 'applied-cryptography', instructions: ['先列威胁模型。'] }, editor])
  assert.equal(defaults.current(), false)
  const first = await load()
  const cryptography = first.catalog.summaries.find(role => role.id === 'applied-cryptography')
  const custom = searchRoleSummaries(first.catalog.summaries, '发版说明')[0]
  assert.equal(first.catalog.summaries.length, 8)
  assert.match(cryptography.version, /^[1-9][0-9]{8}$/)
  assert.equal(first.catalog.resolve(cryptography.id, '1'), undefined)
  assert.match(roleInstruction(first.catalog, cryptography.id, cryptography.version), /先列威胁模型/)
  assert.equal(custom.name, editor.name)
  assert.ok(!Object.hasOwn(custom, 'instructions'))
  assert.deepEqual(first.catalog.summaries, (await createProfileRoleCatalog(dir)()).catalog.summaries)
  await save([{ id: 'applied-cryptography', instructions: ['先列威胁模型。'] },
    { ...editor, instructions: ['先写风险和恢复步骤。'] }])
  assert.equal(first.current(), false)
  const next = (await load()).catalog
  const edited = next.summaries.find(role => role.id === editor.id)
  assert.notEqual(edited.version, custom.version)
  assert.equal(next.resolve(editor.id, custom.version), undefined)
  assert.equal(next.summaries.find(role => role.id === cryptography.id).version, cryptography.version)
  await writeFile(path, '{')
  await assert.rejects(load)
  await save([])
  assert.deepEqual((await load()).catalog.summaries, defaults.catalog.summaries)
})

test('invalid custom configuration fails closed, including duplicate IDs and the phone directory bounds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'expert-config-invalid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'experts.json')
  const load = createProfileRoleCatalog(dir)
  for (const invalid of [[editor, editor], [{ ...editor, id: '../elsewhere' }], [{ ...editor, version: '1' }],
    [{ id: 'missing-required-fields' }],
    Array.from({ length: 58 }, (_, index) => ({ ...editor, id: `editor-${index}` })),
    Array.from({ length: 50 }, (_, index) => ({ ...editor, id: `editor-${index}`, description: '中'.repeat(256),
      keywords: ['文'.repeat(256), '字'.repeat(256)] }))]) {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, experts: invalid }))
    await assert.rejects(load)
  }
  assert.deepEqual(await readdir(dir), ['experts.json'])
  const entries = Array.from({ length: 57 }, (_, index) => ({ ...editor, id: `editor-${index}` }))
  await writeFile(path, JSON.stringify({ schemaVersion: 1, experts: entries }))
  assert.equal((await load()).catalog.summaries.length, 64)
})

test('catalog access is independent of task creation and requires the active authority for that session', async t => {
  const store = await SessionTaskReceipts.open(await mkdtemp(join(tmpdir(), 'catalog-')))
  t.after(() => store.close())
  const catalog = loadRoleCatalog()
  let current = true
  const scope = { accountBindingId: 'account', computerId: 'computer', bindingId: 'binding', workspaceId: 'w', parentSessionId: 's' }
  const contract = new SessionTaskContract(store, () => ({
    scope, isCurrent: () => current, supported: method => method === 'roles.catalog', roleCatalog: () => catalog.summaries,
  }))
  assert.deepEqual(contract.capabilities('w', 's'), { 'roles.catalog': 1 })
  assert.equal(contract.catalog('w', 's').roles.length, 7)
  assert.equal(contract.catalog('w', 'another').status, 'unauthorized')
  current = false
  assert.equal(contract.catalog('w', 's').status, 'unauthorized')
  assert.deepEqual(contract.capabilities('w', 's'), {})
})

test('an rc.5 content refusal discards partial text and preserves billed usage including zero output', async () => {
  let calls = 0
  const model = { async prepareCall(config) { return { config, async *stream() {
    calls++
    yield { type: 'block-start', blockType: 'text' }
    yield { type: 'text-delta', text: 'partial' }
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 0 } }
    throw Object.assign(new Error('refused'), { failure: { code: 'CONTENT_REFUSED' } })
  } } } }
  const signal = new AbortController().signal
  const run = await prepareOfficialRecommendation(model, async () => true)(
    { origin: { model: 'fixture' }, userText: 'question', answerText: 'answer' }, signal)
  assert.deepEqual(await run(signal), { terminal: true, usage: { input: 12, output: 0 } })
  assert.equal(calls, 1)
})
