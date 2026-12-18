import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync, rmdirSync, existsSync, cpSync } from 'node:fs';
import { resolve, relative, dirname } from 'node:path';
const [configPath, ...args] = process.argv.slice(2);
const allowed = resolve(process.env.TEMP);
function inside(p) {
  const rel = relative(allowed, resolve(p));
  assert(rel && !rel.startsWith('..') && !rel.includes(':'));
  return resolve(p);
}
inside(configPath);
const c = JSON.parse(readFileSync(configPath, 'utf8')); inside(c.root);
assert(typeof c.targetVersion === 'string' && /^\d+\.\d+\.\d+$/.test(c.targetVersion));
assert.deepEqual(args.slice(0, 3), ['plugin', '--profile', 'desktop']);
assert(args.includes('--config.update-notifier=false'));
const provider = '@deepseek-ai/dsh-llm-deepseek', connector = '@dshos-link/connector';
const auth = provider + '-api-key';
function put(name, version) {
  const p = inside(resolve(c.root, 'node_modules', name, 'package.json'));
  if (!version) {
    rmSync(p, { force: true });
    if (name === auth && existsSync(dirname(p))) rmdirSync(dirname(p));
    return;
  }
  mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify({ name, version }));
}
let exit = 0;
if (args[3] === 'add') {
  c.adds++;
  const p = inside(resolve(c.root, 'package.json'));
  const m = JSON.parse(readFileSync(p, 'utf8'));
  if (c.recovery === 'stale-helper') {
    const helper = '@dshos-link/connector-updater';
    const previous = m.dependencies[helper];
    if (previous) {
      const target = args.find(arg => /updater-[0-9a-f]{64}\.tgz$/i.test(arg));
      assert.ok(target);
      m.dependencies[helper] = 'file:' + inside(target);
    }
    // Leave all seven files newer than the restored registration on zero-exit install.
    cpSync(inside(resolve(c.root, 'fixture-new')), inside(resolve(c.root, 'node_modules', helper)), { recursive: true });
  }
  m.dependencies[provider] = 'file:synthetic-provider.tgz'; m.dependencies[connector] = c.targetVersion;
  assert(args.includes(auth + '@0.2.0-rc.2'));
  m.dependencies[auth] = '0.2.0-rc.2';
  put(auth, '0.2.0-rc.2');
  if (!m.dsh.profile.bundles.includes(connector)) m.dsh.profile.bundles.push(connector);
  writeFileSync(p, JSON.stringify(m)); writeFileSync(inside(resolve(c.root, 'pnpm-lock.yaml')), 'new-lock');
  put(provider, '0.2.0-rc.2-dshoslink.1'); put(connector, c.postcheck && c.adds === 2 ? '0.1.14' : c.targetVersion);
  if (c.adds === 1) exit = c.firstExit;
} else if (args[3] === 'install') {
  assert(args.includes('--offline'));
  assert(args.includes(c.initial.prior === 'absent' ? '--no-frozen-lockfile' : '--frozen-lockfile'));
  c.restores++;
  if (c.recovery === 'throw' || (c.failSecondRestore && c.restores === 2)) exit = 7;
  else {
    put(provider, c.recovery === 'wrong-provider' ? '0.2.0-rc.2-dshoslink.1' : c.initial.version);
    put(connector, c.recovery === 'wrong-connector' ? '0.1.15' : c.initial.connectorVersion);
    put(auth, c.recovery === 'wrong-auth' ? '0.2.0-rc.2' : c.recovery === 'missing-auth' ? '' : c.initial.authVersion);
    if (c.recovery === 'wrong-auth-name') {
      writeFileSync(inside(resolve(c.root, 'node_modules', auth, 'package.json')), JSON.stringify({ name: 'other', version: c.initial.authVersion }));
    }
    if (c.recovery === 'wrong-auth-spec') {
      const p = inside(resolve(c.root, 'package.json'));
      const m = JSON.parse(readFileSync(p, 'utf8'));
      m.dependencies[auth] = '0.2.0-rc.2';
      writeFileSync(p, JSON.stringify(m));
    }
  }
} else throw Error('Forbidden fixture operation');
c.calls.push({ args, exit }); writeFileSync(configPath, JSON.stringify(c, null, 2));
process.stdout.write('Done in 100ms using pnpm\n', () => process.exit(exit));
