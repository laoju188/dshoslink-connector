// Actual pinned DSH AgentLoop + attachment admission; no external model or user files.
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {SessionMessageQueue} from '../../.test/src/session-message-queue.js';
import {createDshQueuePort,DshMessageQueueDriver} from '../../.test/src/dsh-message-queue-driver.js';
assert.ok(process.env.DSH_CONTENT_SDK_ROOT, 'Set DSH_CONTENT_SDK_ROOT to the official DSH node_modules directory')
const root=resolve(process.env.DSH_CONTENT_SDK_ROOT),load=n=>import(pathToFileURL(join(root,'@deepseek-ai',n,'lib/index.js')).href);
const [{Context},sessionModule,{default:Projections},{default:Agents},{default:Prompt},{default:Tools},llm,{default:Loop},{default:Attachments},{default:Query}]=await Promise.all(
 ['cordis','dsh-session','dsh-session-projection','dsh-agent','dsh-system-prompt','dsh-tools','dsh-llm','dsh-agent-loop','dsh-attachment','dsh-session-query'].map(load));
const version=JSON.parse(await readFile(join(root,'@deepseek-ai/dsh-agent-loop/package.json'),'utf8')).version;
assert.equal(version,process.env.DSH_CONTENT_EXPECTED_VERSION??'0.2.2-rc.5');
const sessionPlugins = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5'].includes(version)
 ? [(await load('dsh-session-store')).default, (await load('dsh-session-data-persisted')).default]
 : [sessionModule.default];
const id=(n=16)=>randomBytes(n).toString('base64url'),wait=async(fn,label)=>{const end=Date.now()+7000;while(!fn()){if(Date.now()>end)throw Error('timeout: '+label);await new Promise(r=>setTimeout(r,10));}};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
export async function fixture(startDesktop=false,images=false){
 const output=resolve(process.env.DSH_QUEUE_TEST_OUTPUT??'.test/queue-fixture');
 await mkdir(output,{recursive:true});
 const directory=await mkdtemp(join(output,'dsh-')),ctx=new Context(),f={calls:[],hold:null,authorized:true,valid:true};
 const ImageAttachments=images?(await load('dsh-attachment-local')).default:Attachments;
 for(const plugin of [...sessionPlugins,Projections,Agents,Prompt,Tools,llm.default,ImageAttachments,Loop,Query])await ctx.plugin(plugin,plugin===ImageAttachments&&images?{dshHome:join(directory,'isolated-host'),maxMessageImageBytes:20*1024*1024}:undefined).await();
 // Newer official compositions require an explicitly selected tool executor,
 // including text-only turns. Keep older SDK fixtures on their original path.
 if(['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5'].includes(version))await ctx.plugin(await load('dsh-tool-registry-native')).await();
 else if(typeof ctx.tools.setExecutor==='function')await ctx.plugin(await load('dsh-tool-executor-native')).await();
 class Model extends llm.LlmAdapter{
  async *stream(options){
   const latest=options.messages.filter(m=>m.role==='user').at(-1);
   const text=latest?.content.filter(c=>c.type==='text').map(c=>c.text).join('')??'';
   const call={text,signal:options.signal,...(images?{content:structuredClone(options.messages.filter(m=>m.role==='user').at(-1)?.content)}:{})};f.calls.push(call);
   if(text.startsWith('hold')){
    f.hold=deferred();await Promise.race([f.hold.promise,new Promise(r=>options.signal.addEventListener('abort',r,{once:true}))]);
   }
   options.signal.throwIfAborted();
   yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:'synthetic:'+text};
   yield {type:'block-end',index:0,block:{type:'text',text:'synthetic:'+text}};yield {type:'finish',reason:{kind:'stop'}};
  }
 }
 ctx.llm.registerAdapter(['isolated-queue'],new Model());
 const handle=await ctx.agents.create({sessionId:randomUUID(),meta:{cwd:directory},agentOptions:{provider:'isolated-queue',model:'fixture'}}),agent=handle.agent;
 // The complete ordinary-session controller/Gateway is outside this harness;
 // its resolver seam returns this already-owned root Agent. Actual loop and
 // admission are unmodified, and the port's rejection boundaries have own tests.
 const resolver={cancel({sessionId}){if(sessionId!==agent.id||f.resolverResult)throw Error('ordinary session refused');agent.cancel({kind:'user'},{keepInbox:true});return {accepted:true};},async resolveAgent(sessionId){if(sessionId!==agent.id)throw Error('wrong session');if(f.resolverResult)return f.resolverResult;return {agent};}};
 ctx.provide('sessionController',resolver);
 let state=null;const store={async read(){return structuredClone(state);},async compareAndSwap(revision,next,guard){guard?.();assert.equal(state?.revision??null,revision);state=structuredClone(next);}};
 const owner=()=>{if(!f.valid)throw Error('owner changed');};
 const queue=await SessionMessageQueue.open(store,id(32),id(),owner);
 if(startDesktop){agent.followup(llm.createUserMessage({content:[{type:'text',text:'hold-existing desktop'}],source:{kind:'user'}}));await wait(()=>f.calls.length===1,'existing desktop');}
 const originalPort=createDshQueuePort(ctx,agent.id),port={...originalPort,async prepare(...args){await f.beforePrepare?.();return originalPort.prepare(...args);}},driver=new DshMessageQueueDriver(port,queue,async()=>()=>{if(!f.authorized)throw Error('auth expired');},owner);
 return Object.assign(f,{ctx,agent,queue,driver,directory,
  async add(text){const key=id();await queue.enqueue(key,JSON.stringify({text}));return key;},
  async close(){driver.close();queue.close();await handle.dispose();await ctx.fiber.dispose();},
  async save(name){await writeFile(join(directory,'result.json'),JSON.stringify({version,name,calls:f.calls.map(v=>v.text),queue:queue.snapshot()},null,2));}});
}


export {id,wait,deferred,llm};
