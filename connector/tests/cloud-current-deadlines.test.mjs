import test from 'node:test'
import assert from 'node:assert/strict'
import {retainedCloud} from './helpers/retained-cloud.mjs'

const offer={ca:'ca',leaf:'leaf',pin:'pin',candidates:[{host:'192.168.1.10',port:1234}],relayKey:{keyId:'id',publicKey:'key'}}
for(const stage of ['lock','read','write'])for(const delay of [19999,20000,20636]){
  test('activation '+stage+' at '+delay+'ms observes local deadline and retries only after a new proof',async t=>{
    const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
    f.wait=step=>{if(step===stage){f.wait=null;f.step(delay)}}
    if(delay<20000)await f.connect()
    else{
      await assert.rejects(f.connect(),/current_expired/)
      assert.equal(f.local,null);assert.equal(f.writes,0)
      assert.deepEqual(f.calls,['connect']);assert.equal(f.events.at(-1),'desktop_activation/failed')
      await f.connect()
    }
    assert.equal(f.local.status,'active');assert.equal(f.invalidations,1)
    assert.equal(f.events.at(-1),'desktop_activation/completed')
  })
}

for(const age of [29999,30000])test('signed authority age '+age+'ms is independent of the local stopwatch',async t=>{
  const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
  f.response=()=>{f.now+=age}
  if(age===29999)await f.connect()
  else{await assert.rejects(f.connect(),/current_scope/);assert.equal(f.local,null)}
})

test('server echo must match the published offer before declaring activation complete',async t=>{
  const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
  await f.connect();f.response=(_,r)=>{r.connection.pin='different'}
  await assert.rejects(f.connect({...offer,revision:4}),/publish_proof/)
  assert.equal(f.events.at(-1),'publish/unknown');assert.equal(f.invalidations,1)
})

test('a slow key load cannot proceed to first publish after the original authority expires',async t=>{
  const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
  const current=await f.connect()
  f.wait=step=>{if(step==='read')f.step(30000)}
  await f.runtime.relayPublicKey()
  assert.throws(()=>f.runtime.matchingOfferRefreshMs(current,offer),/current_expired/)
  assert.deepEqual(f.calls,['connect'])
})

test('a valid read recovers a lost publish response without extending the 120s refresh or 300s offer',async t=>{
  const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
  await f.connect();f.response=op=>{if(op==='publish')throw Error('cloud_pairing_timeout')}
  await assert.rejects(f.connect({...offer,revision:1}),/timeout/)
  f.runtime.close();f.step(30000);await f.open()
  const prior=await f.connect()
  assert.equal(f.runtime.matchingOfferRefreshMs(prior,offer),90000)
  for(const changed of [{ca:'other'},{leaf:'other'},{pin:'other'},{candidates:[]},{relayKey:{keyId:'other'}}])
    assert.equal(f.runtime.matchingOfferRefreshMs(prior,{...offer,...changed}),0)
  for(const age of [119999,120000,299999,300000,300001]){
    f.step(age-(f.now-f.offer.issuedAt))
    const current=await f.connect()
    assert.equal(f.runtime.matchingOfferRefreshMs(current,offer),Math.max(0,120000-age))
  }
  assert.equal(f.calls.filter(op=>op==='publish').length,1)
  assert.equal(f.invalidations,1)
})

test('after publish the second activation cannot use an expired proof or replace the existing identity',async t=>{
  const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
  await f.connect();const saved=structuredClone(f.local)
  f.wait=step=>{if(step==='read'){f.wait=null;f.step(20000)}}
  await assert.rejects(f.connect({...offer,revision:2}),/current_expired/)
  assert.deepEqual(f.local,saved);assert.equal(f.events.at(-1),'desktop_activation/failed')
  const current=await f.connect();assert.equal(f.runtime.matchingOfferRefreshMs(current,offer),100000)
})

for(const mutation of ['valid','inactive','generation','member','account','changed source','revoked','key'])test('fresh relay read after refresh failure checks '+mutation,async t=>{
  const f=retainedCloud();await f.open();t.after(()=>f.runtime.close())
  const current=await f.connect(),r=f.runtime
  if(mutation==='inactive')f.registry.members[0].pairingState='pending'
  if(mutation==='generation')f.registry.registrationGeneration='other'
  if(mutation==='member')f.registry.members[0].keyGeneration='other'
  if(mutation==='account')f.registry.accountBindingId='other'
  if(mutation==='changed source')f.record.journal.revision++
  if(mutation==='revoked')f.local.status='revoked'
  if(mutation==='key')f.local.mobilePublicKeyRaw='other'
  const ops=[]
  r.relayRequest=async op=>{ops.push(op);return {...current,relay:{state:'pending',packet:{header:{expiresAt:f.now+120000}}}}}
  if(mutation==='valid'){
    const key=await r.vault.loadRelayKey(r.snapshot(),current)
    assert.equal(key.keyId,f.record.relayKeyId)
  }else{
    await assert.rejects(r.provisionRelay(f.store,{}, {},true),/registry_scope|local_binding_changed|source_changed/)
    assert.deepEqual(ops,['revoked','key'].includes(mutation)?[]:['relay-read'])
  }
})
