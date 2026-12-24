import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ConnectorUpgrade } from '../dist/connector-upgrade.js';
import { UPGRADE_HELPER_VERSION } from '../dist/connector-upgrade-policy.js';

const fixturePath = process.env.DSHOS_UPGRADE_HELPER_FROM_0214;
assert.ok(fixturePath, 'Set DSHOS_UPGRADE_HELPER_FROM_0214 to dist/updater.tgz from the npm 0.2.14 package');
const fixture = readFileSync(fixturePath);
const fixture15Path = process.env.DSHOS_UPGRADE_HELPER_FROM_0215;
assert.ok(fixture15Path, 'Set DSHOS_UPGRADE_HELPER_FROM_0215 to dist/updater.tgz from npm 0.2.15');
const fixture15 = readFileSync(fixture15Path);
assert.equal(createHash('sha256').update(fixture15).digest('hex'), 'e911c7bd24f4f1e5173b793c98e356144a92c0c89122ab146f3e43c05696c8e5');
assert.equal(createHash('sha256').update(fixture).digest('hex'),
  '8d6ff68704e191a968769275bfc1d63a3a7365685cd6a77ca77ff3c5e7b13c19');

function setup(t, active, oldVersion = '0.1.3', hostVersion = '0.2.2-rc.2', archive = fixture, origin = 'file:connector.tgz') {
  const profile = mkdtempSync(join(tmpdir(), 'dshos-helper-migration-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const installed = join(profile, 'node_modules/@dshos-link/connector-updater');
  const allowed = new Set(['package.json', 'cordis.patch.yml', 'index.js', 'typert.js',
    'client.js', 'LICENSE', 'THIRD_PARTY_NOTICES.md']);
  const tar = gunzipSync(archive, { maxOutputLength: 2 * 1024 * 1024 });
  mkdirSync(installed, { recursive: true });
  for (let offset = 0; offset + 512 <= tar.length && tar[offset];) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString('utf8').split('\0')[0];
    const size = Number.parseInt(header.subarray(124, 136).toString().split('\0')[0], 8);
    assert.equal(header[156], '0'.charCodeAt(0));
    assert.ok(name.startsWith('package/') && allowed.delete(name.slice(8)));
    assert.ok(Number.isSafeInteger(size) && size >= 0 && offset + 512 + size <= tar.length);
    writeFileSync(join(installed, name.slice(8)), tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  assert.equal(allowed.size, 0);
  const journal = join(profile, '.dshos-link/plugin-updater-v1/operation.json');
  const bundle = { name: '@dshos-link/connector-updater', version: oldVersion, enabled: true };
  const connector = { name: '@dshos-link/connector', source: origin, enabled: true };
  if (oldVersion === '0.1.8' || oldVersion === '0.1.9' || oldVersion === '0.1.10') {
    bundle.source = 'file:previous.tgz';
    writeFileSync(join(profile, 'previous.tgz'), archive);
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      dependencies: { [connector.name]: origin, [bundle.name]: bundle.source },
      dsh: { profile: { bundles: [connector.name, bundle.name] } },
    }));
  }
  let locked = false;
  let installs = 0;
  let starts = 0;
  const services = {
    hmr: {}, agents: { list: () => [] }, jobs: { list: () => [] },
    dshosCloudPairing: { canUpgrade: () => true }, profileContext: { dir: profile },
    pluginManager: {
      listPlugins: async () => [],
      listBundles: async () => [bundle, connector],
      removeBundle() { assert.fail('Migrating an updater must preserve the connector'); },
      async installBundle() {
        if (active) assert.ok(locked);
        else assert.equal(readFileSync(journal + '.lock', 'utf8'), `${process.pid}\n`);
        installs++;
        bundle.version = UPGRADE_HELPER_VERSION;
        delete bundle.error;
        services.dshosUpgrade = { helperVersion: UPGRADE_HELPER_VERSION, start() { starts++; } };
        return { application: 'applied' };
      },
    },
  };
  if (active) {
    services.dshosUpgrade = {
      helperVersion: oldVersion,
      coordinator: { pending: null, io: {
        read: () => existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : null,
        async exclusive(work) {
          assert.equal(locked, false);
          locked = true;
          try { return await work(); } finally { locked = false; }
        },
      } },
      start() { assert.fail('The old helper must not run'); },
    };
  } else {
    bundle.error = 'incompatible-version';
  }
  const upgrade = new ConnectorUpgrade({ get: name => services[name] },
    { refresh: async () => {}, snapshot: () => ({ status: 'available' }) }, () => hostVersion);
  function save(value) {
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, JSON.stringify(value));
  }
  return { installed, journal, upgrade, save, counts: () => ({ installs, starts }) };
}

for (const active of [false, true]) {
  test(`rc.2 migrates the published 0.1.3 helper with its journal intact (${active ? 'active' : 'inactive'})`, async t => {
    const f = setup(t, active);
    f.save({ phase: 'succeeded', needsRecovery: false, targetVersion: '0.2.14' });
    const before = readFileSync(f.journal);
    assert.equal((await f.upgrade.start()).started, true);
    assert.deepEqual(f.counts(), { installs: 1, starts: 1 });
    assert.deepEqual(readFileSync(f.journal), before);
    assert.equal(existsSync(f.journal + '.lock'), false);
  });
}

for (const condition of ['edited', 'extra', 'pending']) {
  test(`rc.2 preserves the old 0.1.3 helper when it is ${condition}`, async t => {
    const f = setup(t, false);
    if (condition === 'edited') writeFileSync(join(f.installed, 'index.js'), 'local edit');
    if (condition === 'extra') writeFileSync(join(f.installed, 'extra.txt'), 'local file');
    if (condition === 'pending') f.save({ phase: 'interrupted', needsRecovery: true });
    assert.equal((await f.upgrade.start()).started, false);
    assert.deepEqual(f.counts(), { installs: 0, starts: 0 });
    if (condition === 'pending') assert.equal(JSON.parse(readFileSync(f.journal, 'utf8')).needsRecovery, true);
  });
}

for (const active of [false, true]) {
  test(`rc.3 migrates published 0.1.4 and preserves the journal (${active ? 'active' : 'inactive'})`, async t => {
    const f = setup(t, active, '0.1.4', '0.2.2-rc.3', fixture15);
    f.save({ phase: 'succeeded', needsRecovery: false, targetVersion: '0.2.15' });
    const before = readFileSync(f.journal);
    assert.equal((await f.upgrade.start()).started, true);
    assert.deepEqual(f.counts(), { installs: 1, starts: 1 });
    assert.deepEqual(readFileSync(f.journal), before);
    assert.equal(existsSync(f.journal + '.lock'), false);
  });
}

const fixture16Path = process.env.DSHOS_UPGRADE_HELPER_FROM_0216;
test('rc.5 migrates the official 0.1.5 helper and preserves its journal', { skip: !fixture16Path }, async t => {
  const fixture16 = readFileSync(fixture16Path);
  assert.equal(createHash('sha256').update(fixture16).digest('hex'),
    '35e0faefca923cebae958051c54fee1f7b5e0a9fca98626c427164726ae459cb');
  for (const active of [false, true]) {
    const f = setup(t, active, '0.1.5', '0.2.2-rc.5', fixture16);
    f.save({ phase: 'restored', needsRecovery: false, targetVersion: '0.2.16' });
    const before = readFileSync(f.journal);
    assert.equal((await f.upgrade.start()).started, true);
    assert.deepEqual(f.counts(), { installs: 1, starts: 1 });
    assert.deepEqual(readFileSync(f.journal), before);
    assert.equal(existsSync(f.journal + '.lock'), false);
  }
});

const fixture35Path = process.env.DSHOS_UPGRADE_HELPER_FROM_035;
for (const origin of ['file:connector.tgz', '@dshos-link/connector@0.3.5']) {
  test('0.3.0-rc.3 migrates the published helper without changing the connector route ' + origin,
    { skip: !fixture35Path }, async t => {
      const archive = readFileSync(fixture35Path);
      assert.equal(createHash('sha256').update(archive).digest('hex'),
        '15019a271233294774941062eb9dc24e3847bae512d31aea07ce4ce316f564bf');
      const f = setup(t, false, '0.1.8', '0.3.0-rc.3', archive, origin);
      if (origin.startsWith('file:')) {
        assert.equal((await f.upgrade.start()).started, true);
        assert.deepEqual(f.counts(), { installs: 1, starts: 1 });
      } else {
        for (let click = 0; click < 2; click++) {
          assert.deepEqual(await f.upgrade.start(), { started: false, reason: 'registry-upgrade-required' });
        }
        assert.deepEqual(f.counts(), { installs: 1, starts: 0 });
      }
      assert.equal(existsSync(f.journal + '.lock'), false);
    });
}

const fixture36Path = process.env.DSHOS_UPGRADE_HELPER_FROM_036;
for (const origin of ['file:connector.tgz', '@dshos-link/connector@0.3.6']) {
  test('0.3.0-rc.4 migrates the published helper without changing the connector route ' + origin,
    { skip: !fixture36Path }, async t => {
      const archive = readFileSync(fixture36Path);
      assert.equal(createHash('sha256').update(archive).digest('hex'),
        'b7a75be0c338d93bb603eb4ef5433d6b89e7f44ca0530864829b54a46fc0652c');
      const f = setup(t, false, '0.1.9', '0.3.0-rc.4', archive, origin);
      if (origin.startsWith('file:')) {
        assert.equal((await f.upgrade.start()).started, true);
        assert.deepEqual(f.counts(), { installs: 1, starts: 1 });
      } else {
        for (let click = 0; click < 2; click++) {
          assert.deepEqual(await f.upgrade.start(), { started: false, reason: 'registry-upgrade-required' });
        }
        assert.deepEqual(f.counts(), { installs: 1, starts: 0 });
      }
      assert.equal(existsSync(f.journal + '.lock'), false);
    });
}

const fixture37Path = process.env.DSHOS_UPGRADE_HELPER_FROM_037;
for (const origin of ['file:connector.tgz', '@dshos-link/connector@0.3.7']) {
  test('0.3.0-rc.5 migrates the published helper without changing the connector route ' + origin,
    { skip: !fixture37Path }, async t => {
      const archive = readFileSync(fixture37Path);
      assert.equal(createHash('sha256').update(archive).digest('hex'),
        '715fb5cd3af52764111bd1b981b7aff5d208da52bc139e971b407ffc88e01c63');
      const f = setup(t, false, '0.1.10', '0.3.0-rc.5', archive, origin);
      if (origin.startsWith('file:')) {
        assert.equal((await f.upgrade.start()).started, true);
        assert.deepEqual(f.counts(), { installs: 1, starts: 1 });
      } else {
        for (let click = 0; click < 2; click++) {
          assert.deepEqual(await f.upgrade.start(), { started: false, reason: 'registry-upgrade-required' });
        }
        assert.deepEqual(f.counts(), { installs: 1, starts: 0 });
      }
      assert.equal(existsSync(f.journal + '.lock'), false);
    });
}
