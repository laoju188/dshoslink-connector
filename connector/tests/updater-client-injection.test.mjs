import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {createRequire} from 'node:module'

test('built updater declares its client services before mounting and disposes each overlay once', async () => {
  const require = createRequire(import.meta.url)
  let client
  const load = entry => {
    assert.equal(entry.id, '@dshos-link/connector-updater')
    client = entry.factory(require)
  }
  runInNewContext(readFileSync(new URL('../.updater-build/client.js', import.meta.url), 'utf8'),
    {window: {__ModuleLoader__: {load}}, TextEncoder, TextDecoder, URL})
  const events = []
  const service = {}
  const slots = {
    inject(name, apply) { assert.equal(name, 'shell.overlay'); apply() },
    register(meta, render) {
      assert.equal(meta.id, 'dshos-link-upgrade-progress')
      assert.equal(render().props.remote, service)
      events.push('overlay')
    }
  }
  const remote = {dshosUpgrade:service, async $mount(descriptor) {
    assert.equal(descriptor.package, '@dshos-link/connector-updater')
    events.push('mount')
    return () => events.push('unmount')
  }}
  // rc.2 checks direct service reads against the client module's inject list.
  const context = {
    get remote() { assert.ok(client.inject?.includes('remote'), 'remote missing from client inject'); return remote },
    inject(keys, activate) {
      assert.deepEqual([...keys], ['remote.dshosUpgrade','slots'])
      activate({remote, slots})
      return {dispose() { events.push('detach') }}
    }
  }
  for (let i=0; i<2; i++) {
    const close = await client.apply(context)
    await close()
    assert.deepEqual(events.splice(0), ['mount','overlay','detach','unmount'])
  }
})
