import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWindowsPairingRuntime } from '../dist/pairing-windows-runtime.js'
import { deriveAuthTranscript } from '../dist/pairing-transcript.js'
import { retainedCloud } from './helpers/retained-cloud.mjs'
import { newCloudRelayPrivateKey } from '../dist/cloud-pairing-relay-key.js'

// Real Windows runtime and AUTH implementation. The cloud boundary models the
// real connect contract: publication is observable before protected activation
// finishes. No sockets, service credentials or existing pairing files are used.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-publish-auth-'))
  const keys = generateKeyPairSync('ed25519'), pairingId = Buffer.alloc(16, 91)
  const record = {pairingVersion:1, pairingId:pairingId.toString('base64url'),
    mobilePublicKeyRaw:keys.publicKey.export({format:'jwk'}).x,
    createdAt:Date.now(), updatedAt:Date.now(), status:'active'}
  const protector = {async protect(value){return Buffer.concat([Buffer.from('fixture:'),value])},
    async unprotect(value){assert.equal(value.subarray(0,8).toString(),'fixture:');return value.subarray(8)}}
  const runtime = await createWindowsPairingRuntime({rootDirectory:root, host:'192.168.1.20',
    port:24680, bootstrapPort:24681, allowCreate:true}, {protector,cloudPairingActive:()=>true})
  const f = {runtime, calls:[], invalidations:0, publications:0, gate:undefined,
    failConnect:false, failPublish:false, afterActivation:undefined}
  f.cloud = {async relayPublicKey(){return {keyId:'fixture',publicKey:'fixture'}},
    matchingOfferRefreshMs(){return 0},
    async connect(store, invalidate, offer) {
      f.calls.push(offer?'publish':'connect')
      if(!offer && f.failConnect)throw Error('cloud_pairing_current_denied')
      if(offer){f.publications++;if(f.failPublish)throw Error('cloud_pairing_timeout');f.onPublish?.()}
      await f.gate
      if(!store.read()) {invalidate();f.invalidations++;store.replace(record)}
      f.afterActivation?.()
      return {status:'active'}
    }}
  f.authenticate = () => {
    const nonce=Buffer.alloc(16,92), challenge=runtime.backend.authenticateStart(pairingId,nonce)
    assert.equal(challenge.ok,true,'published address must already accept the paired phone AUTH_START')
    const transcript=deriveAuthTranscript({pairingId,storedServerPin:runtime.identity.pin,clientNonce:nonce,
      serverChallenge:challenge.serverChallenge,connectionGeneration:challenge.connectionGeneration})
    const authenticated=runtime.backend.authenticateResponse(pairingId,nonce,challenge.connectionGeneration,sign(null,transcript,keys.privateKey))
    transcript.fill(0);assert.equal(authenticated.ok,true)
    return {authorization:`DSHOSLinkV1 ${authenticated.connectionToken.toString('base64url')}`,
      generation:authenticated.connectionGeneration.toString('base64url')}
  }
  f.close=async()=>{runtime.dispose();await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100})}
  return f
}

test('first published offer accepts immediate phone authentication, before its HTTP response completes',async()=>{
  const f=await fixture();try {
    let token;f.onPublish=()=>{token=f.authenticate()}
    await f.runtime.activateCloud(f.cloud)
    assert.equal(f.publications,1);assert.equal(f.invalidations,1)
    assert.ok(f.runtime.backend.authorizePairing(token.authorization,token.generation),'post-publication save must not invalidate first AUTH')
  }finally{await f.close()}
})

test('protected activation must complete before any offer is published',async()=>{
  const f=await fixture();let release
  try {
    f.gate=new Promise(resolve=>{release=resolve})
    const pending=f.runtime.activateCloud(f.cloud)
    await new Promise(resolve=>setImmediate(resolve))
    const early=f.publications
    release();await pending
    assert.equal(early,0,'slow protected storage must not expose a premature connection offer')
    assert.equal(f.publications,1)
  }finally{release?.();await f.close()}
})

test('authority rejection prevents publication and does not create local trust',async()=>{
  const f=await fixture();try{
    f.failConnect=true
    await assert.rejects(f.runtime.activateCloud(f.cloud),/cloud_pairing_current_denied/)
    assert.equal(f.publications,0);assert.equal(f.runtime.currentBinding(),undefined)
  }finally{await f.close()}
})

test('context ending after activation prevents publication',async()=>{
  const f=await fixture();try{
    f.afterActivation=()=>f.runtime.dispose()
    await assert.rejects(f.runtime.activateCloud(f.cloud),/cloud_pairing_context_ended/)
    assert.equal(f.publications,0)
  }finally{await f.close()}
})

test('publish failure retains activated identity and retry preserves existing chat authorization',async()=>{
  const f=await fixture();try{
    f.failPublish=true
    await assert.rejects(f.runtime.activateCloud(f.cloud),/cloud_pairing_timeout/)
    assert.ok(f.runtime.currentBinding(),'authoritative activation is recoverable without re-pairing')
    const token=f.authenticate();f.failPublish=false
    await f.runtime.activateCloud(f.cloud)
    assert.equal(f.invalidations,1)
    assert.ok(f.runtime.backend.authorizePairing(token.authorization,token.generation))
  }finally{await f.close()}
})

test('Windows runtime reads back the same signed offer on reopen and only republishes when due',async()=>{
  const f=await fixture(),c=retainedCloud()
  try{
    c.deliver(await newCloudRelayPrivateKey(c.record.desktop.pairingId))
    await c.open()
    c.response=op=>{if(op==='publish')throw Error('cloud_pairing_timeout')}
    await assert.rejects(f.runtime.activateCloud(c.runtime),/timeout/)
    assert.equal(f.runtime.currentBinding().pairingId,c.record.desktop.pairingId)
    c.runtime.close();c.step(30000);await c.open();c.response=null
    assert.equal(await f.runtime.activateCloud(c.runtime),90000)
    assert.deepEqual(c.calls,['connect','publish','connect'])
    // A changed local generation must also fail at the actual Windows relay callback.
    const generation=c.registry.registrationGeneration
    c.registry.registrationGeneration='changed'
    await assert.rejects(f.runtime.maintainCloud(c.runtime,true),/registry_scope/)
    assert.equal(c.calls.at(-1),'relay-read')
    c.registry.registrationGeneration=generation
    c.step(90000);await f.runtime.activateCloud(c.runtime)
    assert.deepEqual(c.calls,['connect','publish','connect','relay-read','connect','publish'])
  }finally{c.runtime?.close();await f.close()}
})
