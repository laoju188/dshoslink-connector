import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Dsh015Api } from '../src/dsh015-api.js'
import { projectCatalog } from '../src/session-model.js'
import { normalizeRuntimeDshVersion } from '../src/runtime-version.js'
import { supportsInAppUpgrade } from '../src/connector-upgrade-policy.js'

const modernHosts = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']
const original = '0.2.2-rc.5'

test('desktop runtime and in-app upgrade admit the exact builds, not neighbouring versions', () => {
  for (const version of [original, ...modernHosts]) {
    assert.equal(normalizeRuntimeDshVersion(version), version)
    assert.equal(supportsInAppUpgrade(version), true)
  }
  for (const version of ['0.3.0-rc.6', '0.3.0-rc.5-extra', '0.3.0-rc.4-extra', '0.3.0-rc.40', '0.3.0-rc.3-extra', '0.3.0', '0.3.0-rc.1-extra', '0.3.0-rc.2-extra']) {
    assert.notEqual(normalizeRuntimeDshVersion(version), version)
    assert.equal(supportsInAppUpgrade(version), false)
  }
})

for (const version of [original, ...modernHosts]) test(`catalog and session selection on ${version} are read-only and independent`, async () => {
  const ctx = new Context()
  const api = new Dsh015Api(ctx, version)
  let legacy = 0, modern = 0
  const provider = 'deepseek-account'
  const defaults = { provider, model: 'first' }
  const selected = { provider, model: 'second' }
  const catalog = () => ({
    default: defaults, routableProviders: [provider], failures: [],
    groups: [{id: provider, name:'A', models:[
      {id: 'first', name: 'First', ...(version !== original ? { badge: 'sample' } : {})},
      {id: 'second', name: 'Second'},
    ]}],
  })
  ctx.provide('modelController', {
    catalog() { modern++; return catalog() },
    initializeDefaultModel() { assert.fail('listing models must not set a default') },
  })
  ctx.provide('sessionController', {
    modelCatalog() { legacy++; return catalog() },
    async *follow() { yield { type:'snapshot', projections:{ values:{ modelSelection:{ next:selected } } } } },
  })
  try {
    const created = projectCatalog(await api.sessions.newSessionModels({ rpcId:'n', payload:{} }), 'n')
    const prior = projectCatalog(await api.sessions.models({ rpcId:'p', payload:{sessionId:'s'} }), 'p')
    assert.deepEqual([legacy,modern],version !== original ? [0,2] : [2,0])
    assert.deepEqual(created.current, defaults)
    assert.deepEqual(prior.current,selected)
    for (const result of [created,prior]) {
      assert.equal(result.partial,false)
      assert.equal(result.routable,true)
      assert.deepEqual(result.groups[0]?.models,[{id:'first',name:'First'},{id:'second',name:'Second'}])
    }
  } finally { api.dispose(); await ctx.fiber.dispose() }
})

for (const host of modernHosts) test(`controller failure on ${host} does not read legacy data or try model initialization`, async () => {
  const ctx = new Context()
  const api = new Dsh015Api(ctx,host)
  let touched=0
  ctx.provide('modelController',{catalog(){ throw Object.assign(new Error('not available'),{code:'models/provider-models-unavailable'}) }})
  ctx.provide('sessionController',{modelCatalog(){ touched++; return {} }})
  try {
    const result = await api.sessions.newSessionModels({rpcId:'err',payload:{}}) as {result:{ok:boolean;error:{code:string}}}
    assert.equal(touched,0)
    assert.equal(result.result.ok,false)
    assert.equal(result.result.error.code,'models/provider-models-unavailable')
  } finally { api.dispose(); await ctx.fiber.dispose() }
})

for (const host of modernHosts) test(`event stream on ${host} owns its answering Peer and cancels it at teardown`,async () => {
  const ctx=new Context()
  const api=new Dsh015Api(ctx,host)
  const controller=new AbortController()
  const peer={signal:controller.signal,dispose:()=>controller.abort()}
  let created=0
  ctx.provide('connection',{createPeer(options:unknown){
    assert.deepEqual(options,{principal:{kind:'owner'},interactions:'answer'})
    created++; return peer
  }})
  ctx.provide('typertGateway',{wireStream:{
    async *open(name:string,body:unknown,up:AsyncIterable<unknown>,owner:unknown,signal:AbortSignal) {
      assert.equal(name,'$events')
      assert.equal(owner,peer)
      assert.ok(signal instanceof AbortSignal)
      for await (const value of up) assert.fail(String(value))
      yield {type:'ready',clientId:'test'}
      if (!signal.aborted) await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))
    }
  }})
  try {
    await api.start()
    assert.equal(created,1)
    await api.dispose()
    assert.equal(peer.signal.aborted,true)
  } finally { await api.dispose(); await ctx.fiber.dispose() }
})
