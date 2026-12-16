import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import {retainedCloud} from './helpers/retained-cloud.mjs'
import {newCloudRelayPrivateKey} from '../dist/cloud-pairing-relay-key.js'
import {CloudPairingHost} from '../dist/cloud-pairing-host.js'

// Exercise the actual registered callbacks with a synthetic controller.
// No native listener or service account is needed.
const source=readFileSync(new URL('../dist/pairing-windows-registration.js',import.meta.url),'utf8')
const ast=ts.createSourceFile('registration.js',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS)
let options
function visit(node){
  if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==='cloudHost')options=node.initializer.arguments[0]
  ts.forEachChild(node,visit)
}
visit(ast)
const bind=(name,controller)=>vm.runInNewContext('('+options.properties.find(x=>x.name?.getText(ast)===name).initializer.getText(ast)+')',{controller,Error})
const seed=retainedCloud()
const key=await newCloudRelayPrivateKey(seed.record.desktop.pairingId)
async function fixture(t,age=0){
  // The same transient RSA pair can be reused across independent synthetic
  // tests. Each signed transfer still has a distinct binding and generation.
  const f=retainedCloud()
  f.deliver({...key,pairingId:f.record.desktop.pairingId},age)
  const cloud=await f.open();t.after(()=>cloud.close())
  await f.connect()
  const stores=f.stores=[]
  const store=label=>({async provision(bytes,binding,authorized,initialOnly){
    assert.deepEqual(authorized(),binding)
    if(label==='credential')assert.equal(initialOnly,true)
    stores.push(label);return 'stored'
  }})
  f.maintain=(recheck=true)=>cloud.provisionRelay(f.store,store('root'),store('credential'),recheck)
  return f
}

for(const age of [0,119999,120000,120001])test('signed remote preparation at '+age+'ms',async t=>{
  const f=await fixture(t,age)
  if(age<120000){
    await f.maintain()
    assert.deepEqual(f.stores,['root','credential']);assert.equal(f.ack,true)
  }else{
    await assert.rejects(f.maintain(),/relay_bootstrap_invalid/);assert.deepEqual(f.stores,[]);assert.equal(f.ack,false)
  }
})

test('acknowledgment saved but reply lost, restart reads the same transfer and does not replay',async t=>{
  const f=await fixture(t)
  f.response=op=>{if(op==='relay-ack')throw Error('cloud_pairing_timeout')}
  await assert.rejects(f.maintain(),/timeout/)
  assert.equal(f.ack,true);f.runtime.close();f.step(30000);await f.open();t.after(()=>f.runtime.close())
  await f.runtime.provisionRelay(f.store,{}, {},true)
  assert.deepEqual(f.stores,['root','credential'])
  assert.deepEqual(f.calls,['connect','relay-read','relay-ack','relay-read'])
})

for(const delay of [19999,20000])test('relay key read takes '+delay+'ms, recheck before any new write',async t=>{
  const f=await fixture(t)
  f.wait=step=>{if(step==='read'){f.wait=null;f.step(delay)}}
  if(delay<20000){
    await f.maintain();assert.equal(f.ack,true)
  }else{
    await assert.rejects(f.maintain(),/current_expired/);assert.deepEqual(f.stores,[]);assert.equal(f.ack,false)
  }
})

for(const change of ['binding','clock','tamper','closed'])test('signed check cannot authorize after '+change,async t=>{
  const f=await fixture(t)
  f.response=(op,current)=>{
    if(change==='binding')f.local.status='revoked'
    if(change==='clock')f.now+=30000
    if(change==='tamper')current.nonce='wrong'
    if(change==='closed')f.runtime.close()
  }
  await assert.rejects(f.maintain(),/current_expired|current_scope|context_ended/)
  assert.deepEqual(f.stores,[]);assert.equal(f.ack,false)
})

test('compiled Windows wiring uses fresh relay authority on LAN refresh failure, never issues a ticket',async t=>{
  const f=await fixture(t),time=f.mono,maintenance=[]
  const cloud=f.runtime
  // This fixture has already loaded its synthetic vault.
  cloud.open=async()=>({});cloud.checkpointDiagnostic=async()=>true
  const runtime={activateCloud:async current=>{assert.equal(current,cloud);await f.connect()},
    maintainCloud:async(current,recheck)=>{assert.equal(current,cloud);maintenance.push(recheck);await f.maintain(recheck)}}
  const controller={currentRuntime:()=>({runtime}),connectorStatus:()=>({state:'READY'}),
    async refreshLanAddresses(){if(f.mono-time>=120000)throw Error('transient fixture')}}
  const host=new CloudPairingHost({supported:async()=>true,create:async()=>cloud,assertNoQrOperation(){},
    available:bind('available',controller),retained:()=>true,monotonic:()=>f.mono,schedule:()=>()=>{},
    activate:bind('activate',controller),maintain:bind('maintain',controller)})
  t.after(()=>host.dispose())
  const owner=host.openView(),pending=f.packet
  f.packet=null
  for(let i=0;i<4;i++){await host.status(owner);f.step(30000)}
  f.deliver(f.key)
  assert.notEqual(f.packet.header.transferId,pending.header.transferId)
  assert.match((await host.status(owner)).message,/更新连接资料/)
  assert.deepEqual(maintenance,[false,false,false,false,true]);assert.equal(f.ack,true)
  assert.deepEqual(f.calls,['connect','connect','relay-read','relay-read','relay-read','relay-read','relay-read','relay-ack'])
})
