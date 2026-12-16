import test from 'node:test'
import assert from 'node:assert/strict'
import {CloudPairingHost} from '../dist/cloud-pairing-host.js'
import {CloudPairingHttpError} from '../dist/cloud-pairing-http.js'
import {ServiceAccessFailure} from '../dist/service-access.js'

const settle=()=>new Promise(resolve=>setImmediate(resolve))
function fixture(t) {
  const f={now:0,activations:[],reads:[],tasks:[],available:true}
  const record=f.record={desktop:{pairingId:'original'},savedReplyText:'same-receipt',
    journal:{last:{state:'paired',desktopSaved:true,phoneSaved:true}}}
  const runtime={snapshot:()=>structuredClone(record),open:async()=>({}),recordAuthentication(){},
    diagnostic:()=>null,preparationDiagnostic:()=>null,checkpointDiagnostic:async()=>f.checkpoint?.(),close(){}}
  const host=f.host=new CloudPairingHost({
    retained:()=>true,supported:async()=>true,available:()=>f.available,create:async()=>runtime,
    monotonic:()=>f.now,assertNoQrOperation(){},
    async activate(){f.activations.push(f.now);return f.activate?.()},
    async maintain(_,recheck){f.reads.push([f.now,!!recheck]);await f.maintain?.()},
    schedule(fn,ms){const task={fn,time:f.now+ms,active:true};f.tasks.push(task);return()=>task.active=false}
  })
  t.after(()=>host.dispose())
  f.start=async()=>{host.resumeRetained();await settle()}
  f.step=async()=>{
    const tasks=f.tasks.filter(task=>task.active)
    assert.equal(tasks.length,1)
    const [task]=tasks;task.active=false;f.now=Math.max(f.now,task.time);task.fn();await settle()
  }
  f.untilRefresh=async()=>{await f.start();host.observeAuthentication('original')();await settle()
    for(let i=0;i<3;i++)await f.step()
    assert.deepEqual(f.reads,[[0,false],[30000,false],[60000,false],[90000,false]])}
  return f
}

for(const delay of [0,8000])test('first local activation expiry retains both saves and overlaps '+delay+'ms of diagnostics with backoff',async t=>{
  const f=fixture(t)
  f.activate=()=>{if(f.activations.length===1){f.now+=20636;throw Error('cloud_pairing_current_expired')}}
  f.checkpoint=()=>{f.now+=delay}
  await f.start()
  assert.deepEqual(f.reads,[])
  const view=f.host.snapshot()
  assert.equal(view.phase,'paired');assert.equal(view.canEnter,false)
  assert.match(view.message,/配对已保留.*电脑.*准备连接/);assert.doesNotMatch(view.message,/手机状态|已完成/)
  await f.step()
  assert.deepEqual(f.activations,[0,50636]);assert.deepEqual(f.reads,[[50636,false]])
  assert.match(f.host.snapshot().message,/正在建立连接/)
})

test('checkpoint cannot overlap a vault operation, expired retry is run only once',async t=>{
  const f=fixture(t);let release
  f.checkpoint=()=>new Promise(resolve=>{release=resolve})
  await f.start();f.now=45000
  assert.equal(f.tasks.filter(x=>x.active).length,0)
  f.checkpoint=null;release();await settle();await f.step()
  assert.deepEqual(f.reads,[[0,false],[45000,false]])
  await f.step();assert.equal(f.now,75000)
})

test('three failed refreshes keep checking existing preparation at the original bounded cadence',async t=>{
  const f=fixture(t);await f.untilRefresh()
  f.activate=()=>{throw Error('cloud_pairing_current_expired')}
  for(let i=0;i<3;i++)await f.step()
  assert.deepEqual(f.reads.slice(4),[[120000,true],[150000,true],[180000,true]])
  assert.match(f.host.snapshot().message,/更新连接资料/)
  assert.equal(f.host.snapshot().canEnter,false)
  f.activate=null;await f.step()
  assert.deepEqual(f.activations,[0,120000,150000,180000,210000])
  assert.deepEqual(f.reads.at(-1),[210000,false]);assert.equal(f.host.snapshot().phase,'connected')
  assert.doesNotMatch(f.host.snapshot().message,/正在更新|暂时/)
})

for(const issue of ['cloud_pairing_connection_unavailable','cloud_pairing_timeout','cloud_pairing_response_expired'])
  test('recoverable refresh '+issue+' requests independent revalidation',async t=>{
    const f=fixture(t);await f.untilRefresh();f.activate=()=>{throw Error(issue)}
    await f.step();assert.deepEqual(f.reads.at(-1),[120000,true])
  })

for(const [reason,failure] of [
  ['binding',Error('cloud_pairing_local_binding_changed')],['proof',Error('cloud_pairing_response_proof')],
  ['refused',new CloudPairingHttpError(403,'account_changed')],['unclassified',Error('unexpected')],
  ['service pause',new ServiceAccessFailure(null)],['rate limit',new CloudPairingHttpError(429,'rate_limited',90000)]
])test(reason+' stops preparation on refresh failure',async t=>{
  const f=fixture(t);await f.untilRefresh();f.activate=()=>{throw failure};await f.step()
  assert.equal(f.reads.length,4)
  if(reason==='rate limit')assert.equal(f.tasks.find(x=>x.active).time,210000)
})

for(const change of ['pairing','receipt','revoked','suspended','closed'])test('late refresh cannot maintain after '+change,async t=>{
  const f=fixture(t);await f.untilRefresh()
  f.activate=()=>{
    if(change==='pairing')f.record.desktop.pairingId='other'
    if(change==='receipt')f.record.savedReplyText='unknown'
    if(change==='revoked')f.record.journal.last.state='revoked'
    if(change==='suspended')f.available=false
    if(change==='closed')f.host.dispose()
    throw Error('cloud_pairing_current_expired')
  }
  await f.step();assert.equal(f.reads.length,4)
})

test('pending relay error survives a page read until its own bounded recheck succeeds',async t=>{
  const f=fixture(t);f.maintain=()=>{throw Error('cloud_pairing_timeout')}
  await f.start();assert.match(f.host.snapshot().message,/远程连接/)
  f.now=5000;await f.host.status(f.host.openView());assert.equal(f.reads.length,1)
  assert.match(f.host.snapshot().message,/远程连接/)
  f.maintain=null;await f.step();assert.equal(f.now,30000);assert.equal(f.reads.length,2)
  assert.doesNotMatch(f.host.snapshot().message,/远程连接/)
})

test('a changed address cannot override a failed refresh retry deadline',async t=>{
  const f=fixture(t);await f.untilRefresh()
  f.activate=()=>{throw new CloudPairingHttpError(429,'rate_limited',90000)}
  await f.step()
  f.now+=5000;f.host.refreshConnection();await settle()
  assert.deepEqual(f.activations,[0,120000])
  assert.equal(f.tasks.find(x=>x.active).time,210000)
  f.activate=null;await f.step();assert.equal(f.reads.at(-1)[0],210000)
})

test('remote maintenance stops on a newly closed context even when a previous refresh once worked',async t=>{
  const f=fixture(t);await f.untilRefresh()
  let reject
  f.activate=()=>new Promise((_,fail)=>{reject=fail})
  await f.step();f.host.invalidateRetiredPairing();reject(Error('cloud_pairing_timeout'));await settle()
  assert.equal(f.reads.length,4);assert.equal(f.tasks.filter(x=>x.active).length,0)
  assert.equal(f.host.snapshot().phase,'loading')
})
