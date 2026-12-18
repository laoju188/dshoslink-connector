// Offline worker for legacy.py. Never import a connector, SDK, or updater service.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import net from 'node:net'
import dns from 'node:dns'
import dgram from 'node:dgram'
import { syncBuiltinESMExports } from 'node:module'

const offline = () => { throw Error('network disabled') }
net.Socket.prototype.connect = net.Server.prototype.listen = offline
dgram.Socket.prototype.bind = dgram.Socket.prototype.send = dns.lookup = offline
globalThis.fetch = offline
syncBuiltinESMExports()

// Add a digest only after reviewing the complete module, the slices below,
// network/file access, and positive and negative replays for the new format.
const reviewed = new Map([
  ['dc45cbb6b3b0db279c3fbddebcbe0f7f4da56601c02b4daa77ef25032ed0d5ad', '0.1.8'],
  ['895a1253ba9214895c8269e7fe5744c51eeaa92364e4dae7ff611133058a0c99', '0.1.9'],
  ['32da869d2989ff9cbdd4cbd43638bad3cc5e3be10b013384ca3bd1994f6972e5', '0.1.10'],
])
const { from, to, phase, helper } = JSON.parse(readFileSync(0, 'utf8'))
assert(['next', 'latest'].includes(phase))
const bytes = readFileSync('parser.bin')
const digest = createHash('sha256').update(bytes).digest('hex')
if (!reviewed.has(digest)) {
  console.error('UNREVIEWED:' + digest)
  process.exit(2)
}
assert.equal(reviewed.get(digest), helper)
const source = bytes.toString('utf8')
function part(start, stop) {
  const i = source.indexOf(start)
  const j = source.indexOf(stop, i)
  assert(i >= 0 && j > i)
  return source.slice(i, j)
}
const code = [
  ...source.match(/^import .* from "node:(?:crypto|fs|path|zlib)";$/gm),
  part('var CONNECTOR =', 'var snapshotOf ='),
  part('var fail =', 'var UPGRADE_HOST_VERSIONS ='),
  part('var legacy =', 'var inject ='),
  part('function stateAdapter(', 'var UpgradeRemote ='),
  'function getDshRuntimeVersion() { return "0.2.2-rc.5" }',
  'export { stateAdapter, fetchBounded, newer, download, assertPackageHost, UPGRADE_HELPER_VERSION }',
].join('\n')
const parser = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
assert.equal(parser.UPGRADE_HELPER_VERSION, helper)
assert(parser.newer(to, from))

const name = '@dshos-link/connector'
const url = 'https://registry.npmjs.org/@dshos-link%2fconnector/'
const tarball = version => 'https://registry.npmjs.org/' + name + '/-/connector-' + version + '.tgz'
const old = readFileSync('old.tgz')
const target = readFileSync('target.tgz')
function metadata(version, tgz) {
  const integrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64')
  return Buffer.from(JSON.stringify({ name, version, dist: { tarball: tarball(version), integrity } }))
}
// Even at next, exercise the old latest parser with synthetic target metadata.
// No claim about live dist-tags, endpoint size, or the user's upgrade permission.
const responses = new Map([
  [url + 'latest', metadata(to, target)], [url + from, metadata(from, old)],
  [tarball(from), old], [tarball(to), target],
])
const seen = []
globalThis.fetch = async (address, options) => {
  assert.equal(options.redirect, 'error')
  assert.equal(options.credentials, 'omit')
  assert(responses.has(address))
  seen.push(address)
  return new Response(responses.get(address))
}
const adapter = parser.stateAdapter({ get: k => k === 'profileContext' ? { dir: process.cwd() } : undefined })
const info = await adapter.latest()
assert.equal(info.version, to)
const previous = await adapter.backup({ source: name + '@' + from, version: from })
adapter.assertCompatible(previous, 'previous')
adapter.assertPrevious(previous)
const candidate = await adapter.download(info)
adapter.assertCompatible(candidate, 'target')
assert.deepEqual(readFileSync(adapter.validateCached(previous)), old)
assert.deepEqual(readFileSync(adapter.validateCached(candidate)), target)
assert.deepEqual(seen, [url + 'latest', url + from, tarball(from), tarball(to)])
parser.assertPackageHost(old, from, '0.3.0-rc.2', 'previous')
parser.assertPackageHost(target, to, '0.3.0-rc.2', 'target')
if (to === '0.3.7') {
  if (from === '0.3.6') parser.assertPackageHost(old, from, '0.3.0-rc.3', 'previous')
  parser.assertPackageHost(target, to, '0.3.0-rc.4', 'target')
}
const read = n => parser.fetchBounded('fixture', 65536, async () => new Response(Buffer.alloc(n)))
assert.equal((await read(65536)).length, 65536)
await assert.rejects(read(65537), { code: 'download-too-large' })
const corrupt = Buffer.from(target)
corrupt[0] ^= 1
await assert.rejects(parser.download(join(process.cwd(), 'bad'), info, async () => new Response(corrupt)),
  { code: 'integrity-failed' })
assert.throws(() => parser.assertPackageHost(old, from, '9.9.9-test', 'previous'),
  { code: 'previous-host-incompatible' })
console.log(JSON.stringify({
  previous: previous.version, target: info.version, phase, helper, parserSha256: digest,
  inputReplay: true, metadataSource: 'synthetic', host: '0.2.2-rc.5',
  hostPolicyAlsoChecked: '0.3.0-rc.2', previousVerified: true, downloadVerified: true, limits: true,
}))
