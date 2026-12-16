// Real runtime, current-proof verification and vault sequencing. Only keys
// generated in memory, a synthetic responder and memory storage are used.
import assert from 'node:assert/strict'
import {generateKeyPairSync,randomBytes,sign,publicEncrypt,createPublicKey,constants} from 'node:crypto'
import {CloudDesktopRuntime} from '../../dist/cloud-pairing-runtime.js'
import {newCloudDesktopRecord,validCloudDesktopRecord} from '../../dist/cloud-pairing-record.js'
import {cloudDigest,cloudSign,cloudVerify} from '../../dist/cloud-pairing-contract.js'
import {registrationTranscript,registrationSign} from '../../dist/dsh-registration-contract.js'

const id=()=>randomBytes(16).toString('base64url')
export function retainedCloud(){
  const service=generateKeyPairSync('ed25519'),mobile=generateKeyPairSync('ed25519')
  const mobilePublicKey=mobile.publicKey.export({format:'jwk'}).x
  const trust={keyId:'fixture',publicKey:service.publicKey.export({format:'jwk'}).x}
  const environment='SANDBOX',product='harmony-dsh',contract='dshos-cloud-pairing-v3'
  const f={now:500000,mono:0,calls:[],events:[],registry:null,local:null,offer:null,invalidations:0,writes:0}
  const record=f.record=newCloudDesktopRecord({registry:null,enrollment:null,registration:null,incomplete:false},'Offline',environment)
  const desktop=record.desktop,attemptId=id()
  const manifest={contract,product,environment,attemptId,mobilePublicKey,desktop,createdAt:400000,expiresAt:700000}
  const body={purpose:'establishPairing',computerId:desktop.computerId,memberId:desktop.memberId,
    newPairingId:desktop.pairingId,newMobilePublicKey:mobilePublicKey,invitationDigest:cloudDigest(manifest),
    accountBindingId:id(),registrationGeneration:id(),memberKeyGeneration:id(),newPairingGeneration:id()}
  const pairingText=JSON.stringify(body)
  const memberSignature=registrationSign('MEMBER-PAIRING/MEMBER',body,record.memberPrivateKey,desktop.memberPublicKey)
  const mobileSignature=sign(null,registrationTranscript('MEMBER-PAIRING/MOBILE',body),mobile.privateKey).toString('base64url')
  const status={attemptId,manifest,desktop,mobilePublicKey,mobileSignature,binding:{pairingId:desktop.pairingId},
    prepared:{pairingText,desktopProof:{memberSignature}},revision:5,state:'paired',desktopSaved:true,phoneSaved:true}
  const reply=(request,result,time)=>{
    const envelope={contract,product,environment,keyId:trust.keyId,requestId:request.requestId,
      requestDigest:cloudDigest(request),serverTime:time,result}
    return JSON.stringify({...envelope,signature:cloudSign('RESPONSE',envelope,service.privateKey)})
  }
  record.savedReplyText=reply({requestId:id()},status,f.now)
  record.journal={contract:'dshos-cloud-desktop-journal-v3',claimId:id(),attemptId,revision:5,
    startedAt:400000,last:status,replyText:record.savedReplyText,pending:null}
  record.relayKeyId=randomBytes(32).toString('base64url')
  assert.equal(validCloudDesktopRecord(record,trust),true)
  f.step=ms=>{f.mono+=ms;f.now+=ms}
  f.deliver=(key,age=0)=>{
    record.relayKeyId=key.keyId;f.key=key
    const header={contract:'dshos-cloud-relay-bootstrap-v1',environment,attemptId,pairingId:desktop.pairingId,
      generation:body.newPairingGeneration,mobilePublicKey,keyId:key.keyId,transferId:id(),
      issuedAt:f.now-age,expiresAt:f.now-age+120000}
    const ciphertext=publicEncrypt({key:createPublicKey({key:Buffer.from(key.publicKey,'base64url'),format:'der',type:'spki'}),
      padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},Buffer.concat([Buffer.from(cloudDigest(header),'base64url'),randomBytes(64)])).toString('base64url')
    f.packet={header,ciphertext,signature:cloudSign('RELAY-BOOTSTRAP',{header,ciphertext},mobile.privateKey)}
    f.ack=false
  }
  f.store={read:()=>f.local,replace:value=>{f.local=structuredClone(value)}}
  f.connect=offer=>f.runtime.connect(f.store,()=>f.invalidations++,offer)
  f.open=async()=>{
    const runtime=f.runtime=new CloudDesktopRuntime({directory:'unused',registrationDirectory:'unused',registryDirectory:'unused',
      name:'Offline',environment,trust,assertCurrent(){},now:()=>f.now,monotonic:()=>f.mono,
      prepare:async()=>{},lock:async()=>{f.wait?.('lock');return {assertHeld(){},async release(){}}},
      protector:()=>({}),observe:(stage,outcome)=>f.events.push(stage+'/'+outcome),
      async post(text){
        const request=JSON.parse(text),{signature,...unsigned}=request
        assert.equal(cloudVerify('REQUEST',unsigned,desktop.registrationPublicKey,signature),true)
        const op=request.operation
        f.calls.push(op)
        if(op==='publish')f.offer=structuredClone(request.payload.offer)
        const now=f.now
        const current={contract:'dshos-cloud-binding-current-v3',product,environment,attemptId,manifest,pairingText,body,
          nonce:cloudDigest(request),issuedAt:now,expiresAt:now+30000,
          computer:{computerId:desktop.computerId,accountBindingId:body.accountBindingId,
            registrationGeneration:body.registrationGeneration,registrationPublicKey:desktop.registrationPublicKey,everDual:false},
          members:[{platform:'dsh',memberId:desktop.memberId,memberPublicKey:desktop.memberPublicKey,keyGeneration:body.memberKeyGeneration}],
          connection:structuredClone(f.offer)}
        if(op==='relay-read'||op==='relay-ack'){
          delete current.connection
          if(op==='relay-ack'){
            assert.equal(request.payload.packetDigest,cloudDigest(f.packet))
            f.ack=true
          }
          current.relay={state:!f.packet?'empty':f.ack?'acknowledged':'pending',packet:f.packet??null}
        }
        f.response?.(op,current)
        return reply(request,current,now)
      }})
    const v=runtime.vault
    v.assertRetirementComplete=async()=>{}
    v.file={read:async()=>{f.wait?.('read');return structuredClone(record)}}
    v.legacy=async()=>({incomplete:false,enrollment:null,registration:null,registry:structuredClone(f.registry)})
    v.registry={write:async(value,guard)=>{f.wait?.('write');guard.assertHeld();f.writes++;f.registry=structuredClone(value)}}
    v.readDiagnostic=async()=>null
    v.relayKey={read:async()=>f.key??{pairingId:desktop.pairingId,keyId:record.relayKeyId,publicKey:'synthetic'}}
    await runtime.open()
    return runtime
  }
  return f
}
