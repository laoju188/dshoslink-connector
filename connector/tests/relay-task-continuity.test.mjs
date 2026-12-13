// Actual pinned DSH AgentLoop and queue driver; transport/auth/storage are explicit
// isolated seams. No real model call, default DSH profile, phone or user files.
import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,wait} from './helpers/dsh-message-queue-fixture.mjs';

test('phone disconnect after admission does not cancel native work; reconnect reads the original result once',async()=>{
  const f=await fixture();
  try{
    const id=await f.add('hold-phone request');await f.driver.pump();
    await wait(()=>f.hold!==null,'accepted native execution');
    f.authorized=false;
    // Lost channel no longer has authority for a new submission.
    await f.driver.pump();
    assert.equal(f.calls[0].signal.aborted,false);assert.equal(f.calls.length,1);
    f.hold.resolve();await wait(()=>f.queue.snapshot().items.find(i=>i.id===id)?.state==='completed','original completion');
    f.authorized=true;
    for(let i=0;i<10;i++){f.queue.snapshot();await f.driver.pump();}
    const item=f.queue.snapshot().items.find(i=>i.id===id),events=f.agent.session.snapshotEvents();
    assert.equal(f.calls.length,1);
    assert.equal(events.filter(e=>e.type==='user/message'&&e.data.id===item.hostRef&&e.data.source.rpcId===item.dispatchId).length,1);
    assert.ok(JSON.stringify(events).includes('synthetic:hold-phone request'));
    await f.save('original execution survives phone disconnect; result not resubmitted');
  }finally{f.hold?.resolve();await f.close();}
});

test('transport loss does not admit a pending second message and a status read cannot resume it',async()=>{
  const f=await fixture();
  try{
    await f.add('hold-first');await f.add('pending-second');await f.driver.pump();
    await wait(()=>f.hold!==null,'first active');f.authorized=false;f.hold.resolve();
    await wait(()=>f.queue.snapshot().items[0].state==='completed','first completed');
    await f.driver.pump();
    assert.equal(f.calls.length,1);assert.equal(f.queue.snapshot().items[1].state,'waiting');
    for(let i=0;i<10;i++)f.queue.snapshot();
    assert.equal(f.calls.length,1);
    f.authorized=true;await f.driver.pump();
    const recovered=f.queue.snapshot();
    assert.equal(recovered.paused,'recovery');
    assert.equal(recovered.items[1].state,'waiting');
    assert.equal(f.calls.length,1,'reconnecting must not replay a waiting message');
    await f.queue.resume(recovered.revision);await f.driver.pump();
    await wait(()=>f.queue.snapshot().items[1].state==='completed','fresh explicit authority');
    assert.deepEqual(f.calls.map(c=>c.text),['hold-first','pending-second']);
  }finally{f.hold?.resolve();await f.close();}
});

test('explicit user pause survives disconnect and reconnect; only explicit resume starts remaining work',async()=>{
  const f=await fixture();
  try{
    await f.add('hold-first');await f.add('pending-second');await f.driver.pump();
    await wait(()=>f.hold!==null,'first active');
    assert.equal(await f.driver.stop(f.driver.runId()),'requested');
    await wait(()=>f.queue.snapshot().items[0].state==='completed','stop acknowledged');
    f.authorized=false;await f.driver.pump();f.authorized=true;await f.driver.pump();
    assert.equal(f.queue.snapshot().paused,'user');assert.equal(f.calls.length,1);
    await f.queue.resume(f.queue.snapshot().revision);await f.driver.pump();
    await wait(()=>f.queue.snapshot().items[1].state==='completed','explicit resumed second');
    assert.equal(f.calls.filter(c=>c.text==='pending-second').length,1);
  }finally{f.hold?.resolve();await f.close();}
});
