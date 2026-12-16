import assert from 'node:assert/strict'
import { build } from 'esbuild'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const bundle = await build({ entryPoints: [fileURLToPath(new URL('../src/client/recommendation-dock.tsx', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', external: ['react', 'react/jsx-runtime'] })
const jsx = (type, props) => ({type, props})
const nextFrame = () => new Promise(resolve => setImmediate(resolve))

function events() {
  const listeners = new Map()
  return {
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn) },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn) },
    fire(name, event = {}) { for (const fn of listeners.get(name) ?? []) fn(event) },
  }
}
function fixture(status = 'idle', text = 'First suggestion') {
  const state = [], effects = [], writes = []
  const newEditor = () => ({...events(), textContent:'', getAttribute:() => null,focus(){document.activeElement=this}})
  let editor = newEditor(), changed, expiry
  let index = 0, refresh, tree, menu = false, gate, viewGate, reject = false
  let offer = status === 'idle' ? {id:'first', text} : undefined, valid = true
  const card = {...events(), isConnected:true, querySelector:selector => selector.startsWith('[role="textbox"]') ? editor : menu}
  const document = {...events(), activeElement:editor, hasFocus:() => true, visibilityState:'visible'}
  const hooks = {
    useSyncExternalStore:(_subscribe, snapshot) => snapshot(),
    useState(initial) {
      const n=index++
      if (!(n in state)) state[n]=typeof initial === 'function' ? initial() : initial
      return [state[n], v => {state[n]=typeof v === 'function' ? v(state[n]) : v}]
    },
    useRef(initial) { const n=index++; return state[n] ??= {current:initial} },
    useCallback(fn, deps) {
      const n=index++, old=state[n]
      if (old && deps.every((d,i) => Object.is(d,old.deps[i]))) return old.fn
      state[n]={fn,deps}
      return fn
    },
    useEffect(fn, deps) {
      const n=index++, old=state[n]
      if (old && deps.every((d,i) => Object.is(d,old.deps[i]))) return
      state[n]={deps}
      effects.push(() => {old?.dispose?.(); state[n].dispose=fn()})
    },
  }
  const module={exports:{}}
  vm.runInNewContext(bundle.outputFiles[0].text, {module,exports:module.exports,EventTarget,Event, crypto:globalThis.crypto,btoa,
    window:{...events(),setTimeout:fn => {expiry=fn;return 1},clearTimeout(){expiry=undefined},setInterval:fn => {refresh=fn;return 2},clearInterval(){}},
    MutationObserver:class { constructor(fn){changed=fn} observe(){} disconnect(){} },
    document,require:name => name==='react' ? hooks : {jsx,jsxs:jsx}})
  const props={session:{sessionId:'s',running:false,awaitingFirstTurn:false,removed:false,pendingSubmissions:[]},
    input:{draft:'',phase:'plain',attachmentIds:[],occurrences:[],queue:[],draftRev:4},
    inputActions:{captureInsertion:() => ({draftRev:props.input.draftRev,start:0,end:0}),
      insertText(text,span) {
        if (span.draftRev!==props.input.draftRev) return false
        writes.push(text);props.input.draft=text;props.input.draftRev++;editor.textContent=text;return true
      }},
    remote:{async request(raw) {
      const {action}=JSON.parse(raw)
      if(action==='validate' && gate) await gate.promise
      if(action==='view' && viewGate) await viewGate.promise
      if(action==='validate' && reject) return {ok:false,error:{code:'denied'}}
      return {ok:true,value:{status:200,body:JSON.stringify({protocolVersion:1,sessionId:'s',status,
        offer:action==='validate' && !valid ? undefined : offer})}}
    }}}
  function render() {
    index=0
    const wrap=module.exports.RecommendationDock({useSession:select=>select(props.session),useInput:select=>select(props.input),
      inputActions:props.inputActions,remote:props.remote,preference:props.preference})
    tree=wrap?.type(wrap.props)
    if (tree?.props.ref) tree.props.ref.current={closest:()=>card}
    for(const fn of effects.splice(0)) fn()
  }
  function find(node, match) {
    if (!node || typeof node!=='object') return
    if (match(node)) return node
    for(const child of [].concat(node.props?.children ?? [])) {
      const hit=find(child,match); if(hit) return hit
    }
  }
  const button=()=>find(tree,n=>n.type==='button')
  return {writes,props,card,get editor(){return editor},document,render,button,
    replaceEditor(){editor=newEditor();document.activeElement=editor;changed?.();render()},
    async ready(){render();await nextFrame();render()},
    key(overrides={}) {const e={key:'Tab',target:editor,preventDefault(){this.defaultPrevented=true},...overrides}
      card.fire('keydown',e);return e.defaultPrevented===true},
    menu(v){menu=v},expire(){valid=false},restore(){valid=true},reject(){reject=true},
    async settle(){await nextFrame();render()},refresh:()=>refresh(),timeout:()=>expiry(),
    delay(){gate=Promise.withResolvers();return ()=>gate.resolve()},
    delayView(){viewGate=Promise.withResolvers();return ()=>viewGate.resolve()},
    status:()=>find(tree,n=>n.props?.role==='status')?.props.children,
    statusProps:()=>find(tree,n=>n.props?.['data-dshos-recommendation-status']!==undefined)?.props,
    preview:()=>find(tree,n=>n.props?.['data-dshos-suggestion']!==undefined)?.props,
    css:()=>find(tree,n=>n.type==='style')?.props.children}
}
const refreshId='abcdef01-2345-4678-9abc-0123456789ab'
const nextRefreshId='01234567-89ab-4cde-b012-3456789abcde'
function accountFixture(recovery='refresh'){
  const d=fixture('account'), requests=[]
  const target={isConnected:true,checkVisibility:()=>true,getClientRects:()=>[{}]}
  const response=(r,status='account',sessionId='s',id)=>({ok:true,value:{status:200,
    body:JSON.stringify({protocolVersion:1,sessionId,status,accountRecovery:r,refreshId:id})}})
  const service={view:()=>response(recovery,'account','s',refreshId),recover:()=>response('pending')}
  d.props.remote.request=async raw=>{
    const req=JSON.parse(raw)
    requests.push(req)
    return req.action==='refresh-account'?service.recover():service.view(req)
  }
  return Object.assign(d,{requests,target,service,response,
    click:(button=d.button())=>button.props.onClick({currentTarget:target}),
    actions:()=>requests.map(req=>req.action)})
}
test('only the current account refresh capability exposes an explicit button',async()=>{
  for(const [flag,expected] of [['pending',/正在核对/],['cooldown',/稍后.*账号与余额.*重新登录原账号/],['signed-out',/设置.*登录/],['future',/账号与余额/]]){
    const d=accountFixture(flag);await d.ready();await d.refresh();d.render()
    assert.match(d.status(),expected);assert.equal(d.button(),undefined);assert.deepEqual(d.actions(),['view','view'])
  }
  const d=accountFixture();d.service.view=()=>d.response('refresh','unsupported','s',refreshId)
  await d.ready();assert.equal(d.button(),undefined)
})
test('legacy, malformed and non-v4 refresh IDs never enable account actions',async()=>{
  for(const id of [undefined,null,1,[refreshId],{},'',refreshId.toUpperCase(),refreshId+'\n',' '+refreshId,
    refreshId.replace('-4','-5'),refreshId.replace('-9','-c'),refreshId.slice(1)]){
    const d=accountFixture();await d.ready();const old=d.button()
    d.service.view=()=>d.response('refresh','account','s',id)
    await d.refresh();d.render()
    assert.equal(d.button(),undefined);assert.match(d.status(),/账号与余额/)
    d.click(old);assert.deepEqual(d.actions(),['view','view'])
  }
})
test('a stale click cannot borrow a replacement ID and only refresh sends that ID',async()=>{
  const d=accountFixture();await d.ready()
  const old=d.button(), view=d.requests[0]
  assert.deepEqual(Object.keys(view).sort(),['action','protocolVersion','sessionId','viewId'])
  d.service.view=()=>d.response('refresh','account','s',nextRefreshId)
  await d.refresh();d.render();d.click(old)
  assert.deepEqual(d.requests,[view,view])
  d.click();await d.settle();d.props.input.draft='new';d.render()
  assert.deepEqual(d.requests,[view,view,{...view,action:'refresh-account',refreshId:nextRefreshId},{...view,action:'leave'}])
})
test('validation sends only the offer ID even if the reply also included a refresh ID',async()=>{
  const d=fixture(),requests=[]
  const request=d.props.remote.request
  d.props.remote.request=async raw=>{
    requests.push(JSON.parse(raw))
    const result=await request(raw)
    result.value.body=JSON.stringify({...JSON.parse(result.value.body),refreshId})
    return result
  }
  await d.ready();assert.ok(d.key());await d.settle()
  assert.deepEqual(requests[1],{...requests[0],action:'validate',offerId:'first'})
  assert.ok(requests.every(r=>!('refreshId' in r)))
  assert.deepEqual(d.writes,['First suggestion'])
})
test('manual refresh shares the visible lease, respects keyboard focus and deduplicates through pending',async()=>{
  const d=accountFixture(), wait=Promise.withResolvers()
  d.service.recover=()=>wait.promise
  await d.ready();const b=d.button()
  assert.equal(b.props.type,'button');assert.equal(b.props.children,'刷新账号资料');assert.match(b.props.title,/重新登录/)
  let prevented=false;b.props.onMouseDown({preventDefault(){prevented=true}});assert.ok(prevented)
  assert.equal(d.key(),false);assert.deepEqual(d.actions(),['view'])
  d.document.activeElement=d.target;d.click(b);d.click(b);d.render()
  assert.equal(d.document.activeElement,d.editor)
  assert.match(d.status(),/正在核对/);assert.equal(d.button(),undefined)
  await d.refresh()
  assert.deepEqual(d.requests[1],{...d.requests[0],action:'refresh-account',refreshId})
  wait.resolve(d.response('pending'));await d.settle()
  assert.match(d.status(),/正在核对/);assert.equal(d.button(),undefined)
  d.service.view=()=>d.response(undefined,'idle')
  await d.refresh();d.render()
  assert.equal(d.status(),undefined);assert.deepEqual(d.actions(),['view','refresh-account','view']);assert.deepEqual(d.writes,[])
})
test('old view cannot overwrite refresh, including late errors, and failures never auto-retry',async()=>{
  for(const stale of ['resolve','reject']){
    const d=accountFixture(), old=Promise.withResolvers();await d.ready()
    d.service.view=()=>old.promise;const poll=d.refresh()
    d.click();await d.settle();old[stale](d.response('refresh','account','s',nextRefreshId));await poll;d.render()
    assert.match(d.status(),/正在核对/);assert.equal(d.button(),undefined)
  }
  const d=accountFixture();await d.ready()
  d.service.recover=()=>({ok:false});d.click();await d.settle()
  assert.match(d.status(),/稍后/);assert.equal(d.button(),undefined)
  await d.refresh();d.render();assert.equal(d.button(),undefined)
  d.service.view=()=>d.response('refresh','account','s',nextRefreshId)
  await d.refresh();d.render();assert.ok(d.button())
  assert.deepEqual(d.actions(),['view','refresh-account','view','view'])
})
test('a blocked or stale button cannot refresh, including after loss of the preference or view',async()=>{
  for(const stop of [d=>d.document.visibilityState='hidden',d=>d.document.hasFocus=()=>false,
    d=>d.target.checkVisibility=()=>false,d=>d.target.isConnected=false,d=>d.menu(true),
    d=>d.editor.textContent='new',d=>d.editor.checkVisibility=()=>false,d=>d.props.input.draftRev++,
    d=>d.card.fire('compositionstart',{target:d.editor}),d=>d.replaceEditor(),d=>d.timeout(),
    d=>d.props.input.attachmentIds=['new'],d=>d.props.input.draft='new',d=>d.props.session.running=true,
    d=>d.props.session.sessionId='other',d=>d.props.preference.snapshot=()=>false]){
    const d=accountFixture();d.props.preference={snapshot:()=>'first'};await d.ready()
    const b=d.button();stop(d);d.render();d.click(b);await d.settle()
    assert.ok(!d.actions().includes('refresh-account'));assert.deepEqual(d.writes,[])
  }
})
test('a silent refresh times out, resumes only polling and discards the late reply',async()=>{
  const d=accountFixture(), wait=Promise.withResolvers()
  d.service.recover=()=>wait.promise;await d.ready();d.click();d.timeout();d.render()
  assert.match(d.status(),/稍后/);assert.equal(d.button(),undefined)
  d.service.view=()=>d.response('signed-out');await d.refresh();d.render()
  wait.resolve(d.response('refresh','account','s',nextRefreshId));await d.settle()
  assert.match(d.status(),/登录/);assert.equal(d.button(),undefined)
  assert.deepEqual(d.actions(),['view','refresh-account','view'])
})
test('a refresh receipt cannot replace a new session view or a draft',async()=>{
  for(const draft of [false,true]){
    const d=accountFixture(), wait=Promise.withResolvers()
    d.service.recover=()=>wait.promise;await d.ready();d.click()
    if(draft)d.props.input.draft='mine'
    else{d.props.session.sessionId='next';d.service.view=()=>d.response('signed-out','account','next')}
    d.render();await d.settle();wait.resolve(d.response('cooldown'));await d.settle()
    if(draft){assert.equal(d.status(),undefined);assert.equal(d.props.input.draft,'mine')}
    else assert.match(d.status(),/登录/)
    assert.deepEqual(d.writes,[])
  }
})
test('missing DSH details point to the account settings without blaming sign-in',async()=>{
  const d=fixture('account');await d.ready()
  assert.equal(d.status(),'暂未获取到 DSH 账号信息，请在设置中查看「账号与余额」')
  assert.equal(d.button(),undefined);assert.equal(d.key(),false)
  d.props.input.draft='mine';d.render()
  assert.equal(d.status(),undefined);assert.deepEqual(d.writes,[])
})
test('status reserves a wrapping row in the host zero-height overlay only while present',async()=>{
  for(const status of ['account','unsupported','limit','unavailable']){
    const d=fixture(status);await d.ready()
    const props=d.statusProps()
    assert.notEqual(props.style?.position,'absolute')
    assert.equal(props['data-dshos-recommendation-status'],'')
    assert.match(d.css(),/\[data-composer-overlay\]:has\(\[data-dshos-recommendation-status\]\)\s*\{[^}]*position:\s*relative[^}]*height:\s*auto/)
    assert.match(d.css(),/\[data-dshos-recommendation-status\]\s*\{[^}]*overflow-wrap:\s*anywhere/)
  }
})
test('empty focused editor shows a hint only; plain Tab inserts it once without a send or clipboard API', async()=>{
  const d=fixture();await d.ready();assert.ok(d.button());assert.equal(d.props.input.draft,'')
  assert.ok(d.key());d.key({repeat:true});await d.settle()
  assert.deepEqual(d.writes,['First suggestion']);assert.equal(d.button(),undefined)
})
test('clicking preview text restores the empty editor before Tab without adopting or sending',async()=>{
  for(const text of ['继续', '分组清单\n\n'+'条目\n'.repeat(20)]){
    const d=fixture('idle',text);await d.ready()
    d.document.activeElement={}
    d.preview().children[0].props.onClick({button:0})
    assert.equal(d.document.activeElement,d.editor)
    assert.deepEqual(d.writes,[])
    assert.equal(d.key(),true)
    await d.settle();assert.deepEqual(d.writes,[text])
  }
})
test('a stale, modified, or non-primary preview click leaves focus alone',async()=>{
  for(const reason of ['right','prevented','menu','text','detached','session','running','composition','background']){
    const d=fixture();await d.ready()
    const click=d.preview().children[0].props.onClick
    const other={};d.document.activeElement=other
    if(reason==='menu')d.menu(true)
    if(reason==='text')d.editor.textContent='new'
    if(reason==='detached')d.card.isConnected=false
    if(reason==='session'){d.props.session.sessionId='different';d.render()}
    if(reason==='running'){d.props.session.running=true;d.render()}
    if(reason==='composition')d.editor.fire('compositionstart',{})
    if(reason==='background')d.document.visibilityState='hidden'
    click({button:reason==='right'?2:0,defaultPrevented:reason==='prevented'})
    assert.equal(d.document.activeElement,other,reason)
    assert.deepEqual(d.writes,[])
  }
})
test('click uses the same guarded editor insertion',async()=>{
  const d=fixture();await d.ready();d.button().props.onClick();await d.settle();assert.deepEqual(d.writes,['First suggestion'])
})
test('all suggestions wrap and scroll by available width, with exact text preserved on Tab and click',async()=>{
  for(const text of ['继续','请先说明这两种方法的适用条件，再逐项比较需要准备的材料。','x'.repeat(110),
    'y'.repeat(111),'第一步\n\n第二步\n  补充内容', '长'.repeat(800)]){
    for(const method of ['click','tab']){
      const d=fixture('idle',text);await d.ready()
      assert.equal(d.preview().children[0].props.children,text)
      assert.ok(!('data-dshos-suggestion-expanded' in d.preview()))
      const rule=d.css().match(/\[data-dshos-suggestion\] span\s*\{([^}]*)\}/)[1]
      assert.match(rule,/white-space:\s*pre-wrap/)
      assert.match(rule,/overflow-wrap:\s*anywhere/)
      assert.match(rule,/overflow(?:-y)?:\s*auto/)
      assert.match(rule,/max-block-size:/)
      assert.doesNotMatch(d.css(),/ellipsis|nowrap|data-dshos-suggestion-expanded/)
      if(method==='click')d.button().props.onClick()
      else assert.ok(d.key())
      await d.settle()
      assert.deepEqual(d.writes,[text]);assert.equal(d.preview(),undefined)
    }
  }
})
test('replacing the editor cancels its old validation and lets the same offer be adopted again',async()=>{
  for(const action of ['tab','click']){
    const d=fixture();await d.ready()
    const complete=d.delay();assert.ok(d.key())
    d.replaceEditor();complete();await d.settle()
    assert.deepEqual(d.writes,[]);assert.ok(d.button())
    if(action==='tab')assert.ok(d.key())
    else d.button().props.onClick()
    await d.settle();assert.deepEqual(d.writes,['First suggestion'])
  }
})
test('composition withdraws this desktop view until the composer can display a suggestion',async()=>{
  const d=fixture(), requests=[]
  const request=d.props.remote.request
  d.props.remote.request=raw=>{requests.push(JSON.parse(raw));return request(raw)}
  await d.ready()
  d.card.fire('compositionstart',{target:d.editor})
  await d.refresh()
  assert.deepEqual(requests.map(r=>r.action),['view','leave'])
  assert.equal(requests[0].viewId,requests[1].viewId)
  d.card.fire('compositionend',{target:d.editor})
  await d.settle()
  assert.equal(requests[2].action,'view')
  assert.notEqual(requests[2].viewId,requests[0].viewId)
  assert.ok(d.button())
})
test('moving focus out and back between external controls cancels a pending mouse acceptance',async()=>{
  const d=fixture(), original={}
  await d.ready();d.document.activeElement=original
  const finish=d.delay();d.button().props.onClick()
  d.document.activeElement={};d.document.fire('focusin',{target:d.document.activeElement})
  d.document.activeElement=original;d.document.fire('focusin',{target:original})
  finish();await d.settle()
  assert.deepEqual(d.writes,[])
})
test('modified keys, composition, foreign focus and host-owned menu gestures retain their normal behavior',async()=>{
  const d=fixture();await d.ready()
  for(const e of [{key:'Enter'},{key:'a'},{repeat:true},{shiftKey:true},{ctrlKey:true},{metaKey:true},{altKey:true},{isComposing:true},{keyCode:229},{target:{}},{defaultPrevented:true}]) {
    d.key(e)
  }
  d.menu(true);assert.equal(d.key(),false);d.menu(false)
  d.editor.fire('compositionstart');assert.equal(d.key(),false);d.editor.fire('compositionend');assert.equal(d.key(),false)
  d.document.activeElement={};assert.equal(d.key(),false);await d.settle();assert.deepEqual(d.writes,[])
})
test('typing during validation, switching editor or leaving focus preserves the draft',async()=>{
  for(const change of [d=>{d.props.input.draft='mine'; d.props.input.draftRev++;d.render()},
    d=>{d.props.inputActions={...d.props.inputActions};d.render()},d=>d.card.fire('focusout'),
    d=>d.editor.fire('compositionstart'),d=>{d.card.isConnected=false}]) {
    const d=fixture();await d.ready();const release=d.delay();assert.ok(d.key());change(d);release();await d.settle();assert.deepEqual(d.writes,[])
  }
})
test('existing draft, references, attachments or pending submit hide the hint',async()=>{
  for(const fields of [{draft:'mine'},{attachmentIds:['a']},{occurrences:[{}]},{phase:'sending'},{queue:[{}]}]) {
    const d=fixture();Object.assign(d.props.input,fields);await d.ready();assert.equal(d.button(),undefined);assert.equal(d.key(),false)
  }
})
test('an expired offer stays unavailable through a stale refresh; a new successful lookup can restore it',async()=>{
  const d=fixture();await d.ready();const done=d.delayView(),old=d.refresh();d.expire();d.key()
  await d.settle();done();await old;d.render();assert.equal(d.button(),undefined);assert.ok(d.status());d.restore()
  await d.refresh();d.render();assert.ok(d.button());assert.ok(d.key());await d.settle();assert.equal(d.writes.length,1)
})
test('rejected owner gateway validation never inserts',async()=>{
  const d=fixture();await d.ready();d.reject();d.key();await d.settle();assert.ok(d.status());assert.deepEqual(d.writes,[])
  assert.ok(d.button());assert.equal(d.statusProps()['data-dshos-recommendation-status'],'')
  assert.match(d.css(),/\[data-dshos-recommendation-status\]\s*\+\s*\[data-dshos-suggestion\]\s*\{[^}]*margin-block-start:/)
})
