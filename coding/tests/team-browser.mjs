// Browser smoke test, no npm dependencies: node tests/team-browser.mjs (requires google-chrome).
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const publicDir=join(dirname(fileURLToPath(import.meta.url)),'../public');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYJkAAAAASUVORK5CYII=','base64');
const agents=['antigravity','kiro','codex','cursor'].map(id=>({id,name:id,available:true,models:[{id:id+'-model',name:id+' model'}],defaultModel:id+'-model'}));
const session={id:'individual',title:'Parser fixes',project:'alpha',agent:'codex',model:'codex-model',mode:'edits',status:'completed'};
const events=[
 {type:'user',data:{text:'Check the parser'}},
 {type:'tool',data:{id:'cmd1',title:'Read parser',status:'running'}},
 {type:'usage',data:{threadId:'private-thread',total:{totalTokens:190342}}},
 {type:'tool',data:{id:'cmd1',title:'Read parser',status:'completed'}},
 {type:'usage',data:{threadId:'private-thread',total:{totalTokens:225418}}},
 {type:'assistant',data:{text:'### Review results\n1. **Parser** handles empty input.\n2. **Tests** passed.\n\n| Check | Outcome |\n|---|---|\n| **Parser** | Empty input handled |\n| Tests | 55 passed |'}}
].map((e,i)=>({...e,seq:i+1,job_id:'job',ts:new Date().toISOString()}));
let pendingApproval=false;
let sent=[],run=null,messages=[],legacy=false,normalBusy=false,failNext=false;
const server=createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');const path=url.pathname;
 const send=(d,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(d));};
 if(path==='/health/features'){if(legacy){res.writeHead(404,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'not found'}));}res.writeHead(200,{'Content-Type':'application/json'});return res.end(JSON.stringify({teamChat:true,teamChatVersion:1}));}
 if(path.startsWith('/api/')){
  if(path.startsWith('/api/teams/slow')||path.startsWith('/api/teams/fast')){
    const id=path.split('/')[3],other={...run,id,title:id+' chat',status:'ready'};
    if(path.endsWith('/chat')){
      if(id==='slow')await sleep(650);
      return send({run:other,messages:[{id,role:'agy',text:id+' conversation',attachments:[]}]});
    }
    await sleep(1200);
    return send({run:other,members:[]});
  }
  if(path==='/api/bootstrap')return send({csrf:'test',user:{login:'owner@test'},projects:[{id:'alpha',name:'Alpha'}],agents,sessions:[session]});
  if(path==='/api/teams/t1/voice'||path==='/api/teams/draft/voice'){
    let body='';for await(const data of req) body+=data;
    const b=JSON.parse(body);
    if(b.action==='start')return send({id:'voice-test'});
    if(b.action==='audio' && b.audio)return send({text:'Fix parser'});
    if(b.action==='finish')return send({prompt:'Fix parser.ts',transcript:'Fix parser'});
    return send({});
  }
  if(path==='/api/sessions/individual/voice'){
    let body='';for await(const data of req) body+=data;
    const b=JSON.parse(body);
    if(b.action==='start')return send({id:'voice-test'});
    if(b.action==='audio' && b.audio)return send({text:'Fix parser'});
    if(b.action==='finish')return send({prompt:'Fix parser.ts',transcript:'Fix parser'});
    return send({});
  }
  if(path==='/api/sessions/individual/mode' && req.method==='POST'){
    let raw='';for await(const chunk of req)raw+=chunk;
    session.mode=JSON.parse(raw).mode;
    return send({session});
  }
  if(path==='/api/sessions/individual/events'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': connected\n\n');return;}
  if(path==='/api/sessions/individual')return send({session,events,jobs:[],approvals:[]});
  if(path==='/api/teams/usage'){const metric={usd:.7945539,samples:28,input:1964379,output:3532,unpriced:0};return send({usage:[{agent:'antigravity',account:'team@example.com',ok:true,meters:[{label:'Gemini models, weekly',usedPercent:100}]},{agent:'kiro',ok:true,meters:[{label:'Credits this month',usedPercent:39.2}]},{agent:'cursor',ok:true,plan:'Plus',meters:[{label:'Included usage',usedPercent:14.2}]}],gpt:{month:metric,today:metric,conversation:metric,note:'Estimate, not the AWS invoice'}});}
  if(path==='/api/teams/config')return send({agents});
  if(path==='/api/teams'&&req.method==='GET')return send({runs:run?[run]:[]});
  if(req.method==='POST'){
   if(failNext){failNext=false;return send({error:'Temporary connection failure. Try sending again.'},503);}
   let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw);sent.push({path,body});
   if(path==='/api/teams'){run={...body,pass:1,id:'t1',title:'Screenshot chat',project:'alpha',status:'working'};messages.push({id:'u1',role:'user',text:body.prompt,attachments:body.attachments.map(a=>({name:a.name,kind:'image',path:'upload.png'}))});return send({run},201);}
   if(path==='/api/teams/t1/messages'){messages.push({id:'u2',role:'user',text:body.prompt,attachments:[]});return send({run},202);}
   if(path==='/api/teams/t1/settings'){Object.assign(run,body);return send({run});}
   if(path==='/api/teams/t1/handoff'){
     run={...run,lead:body.lead,status:'working',updated_at:'2026-12-12T20:16:22Z'};
     return send({run},202);
   }
   if(path==='/api/teams/t1/resume'){
     run={...run,pass:3,max_passes:3,status:'working',detail:'AGY working',updated_at:'2026-12-12T20:16:20Z'};
     return send({error:'Only stopped or interrupted runs can resume'},409);
   }
   return send({ok:true});
  }
  if(path==='/api/teams/t1')return send({run,members:legacy||normalBusy?[{id:'a1',agent:'antigravity',model:'agy-model',role:'working',jobs:[{status:'running'}],approvals:pendingApproval?[{id:'req',title:'Run unit tests',detail:'flutter test test/coding_tables_test.dart'}]:[]},{id:'k1',agent:'kiro',model:'kiro-model',role:'kiro',jobs:[{status:'running'}],approvals:[]}]:[]});
  if(path==='/api/sessions/a1')return send({events:[{seq:1,type:'user',data:{text:'Fix Bent'},job_id:'j1'},{seq:2,type:'assistant',data:{text:'I am updating the UI and have delegated clipboard support to Kiro.'},job_id:'j1'}]});
  if(path==='/api/sessions/k1')return send({events:[{seq:1,type:'tool',data:{title:'Implementing clipboard support'},job_id:'j2'},{seq:2,type:'assistant',data:{text:('### Implementation notes\nBuilding the image reader.\n\n| File | Result |\n|---|---|\n| Parser | Passed |\n\n').repeat(30)},job_id:'j2'}]});
  if(path==='/api/teams/t1/chat')return send({run,messages});
  if(path==='/api/teams/t1/image'){res.writeHead(200,{'Content-Type':'image/png'});return res.end(png);}
  if(path==='/api/usage')return send({usage:[],gpt:{month:{usd:1.25,samples:4,input:1000,output:100,unpriced:0},today:{usd:0.25,samples:1,input:100,output:10,unpriced:0},conversation:url.searchParams.get('session')?{usd:0.5,samples:1,input:40,output:8,unpriced:0}:null,models:[{model:'global.openai.gpt-6.2-sol',usd:1.25}],unreportedJobs:0,note:'Estimate, not the AWS invoice'}});
  return send({sessions:[],agents,projects:[],results:[]});
 }
 try{const file=readFileSync(join(publicDir,path==='/'?'index.html':path.slice(1)));res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html'});res.end(file);}catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
const profile=mkdtempSync('/tmp/companion-browser-');
const chrome=spawn('/usr/bin/google-chrome',['--headless','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--no-sandbox','--disable-gpu','--remote-debugging-port=0','--user-data-dir='+profile,'--window-size=390,844','about:blank'],{stdio:'ignore'});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let socket;
try{
 let lines;for(let i=0;i<100;i++){try{lines=readFileSync(join(profile,'DevToolsActivePort'),'utf8').trim().split('\n');break;}catch{await sleep(100);}}assert(lines,'Chrome did not start');
 const targets=await(await fetch(`http://127.0.0.1:${lines[0]}/json/list`)).json();
 socket=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>socket.onopen=r);
 let next=0;const pending=new Map();socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}};
 const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
 const evaluate=async(expression)=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
 const wait=async(expression)=>{for(let i=0;i<100;i++){if(await evaluate(expression))return;await sleep(100);}throw new Error('Timed out: '+expression);};
 await call('Page.enable');await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
 await call('Page.navigate',{url:`http://127.0.0.1:${port}/team.html`});await wait("document.querySelector('#agy-model')?.options.length===1");
 await wait("document.querySelector('#usage-summary').textContent.includes('$0.7946')&&document.querySelector('#usage-summary').textContent.includes('Cursor 14.2% used')");
 assert(await evaluate("document.querySelector('#settings').hidden"),'Settings should be hidden by default');
 // Review captures use this isolated mock server; no live conversation is changed.
 for(const width of [390,768,1280]){
  await call('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width===390});
  await call('Page.navigate',{url:`http://127.0.0.1:${port}/team.html`});
  await wait("document.querySelector('#agy-model')?.options.length===1");
  assert(await evaluate('document.documentElement.scrollWidth<=innerWidth'),'Layout overflows at '+width);
  const capture=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
  writeFileSync(`.ui-review/2026-12-10-team/empty-${width}.png`,Buffer.from(capture.data,'base64'));
  writeFileSync(`.ui-review/2026-12-10-team/accessibility-${width}.json`,JSON.stringify(await call('Accessibility.getFullAXTree'),null,2));
 }
 await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
 await call('Page.navigate',{url:`http://127.0.0.1:${port}/team.html`});
 await wait("document.querySelector('#agy-model')?.options.length===1");
 await evaluate("document.querySelector('#settings-button').click()");
 assert.equal(await evaluate('document.activeElement.id'),'refresh-config');
 await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
 assert(await evaluate("document.querySelector('#settings').hidden && document.activeElement.id==='settings-button'"),'Escape must close settings and return focus');
 await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
 assert.equal(await evaluate("getComputedStyle(document.querySelector('#new-chat')).transitionDuration"),'0s');
 await evaluate("window.pressEvents=[];window.pressObserver=new PerformanceObserver(list=>window.pressEvents.push(...list.getEntries().map(e=>({name:e.name,duration:e.duration}))));window.pressObserver.observe({type:'event',buffered:true,durationThreshold:16})");
 await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
 await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
 const focusShot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});writeFileSync('.ui-review/2026-12-10-team/keyboard-focus.png',Buffer.from(focusShot.data,'base64'));
 await call('Emulation.setCPUThrottlingRate',{rate:4});
 const feedback=await evaluate("(()=>{const t=performance.now();document.querySelector('#settings-button').click();return {ms:performance.now()-t,open:!document.querySelector('#settings').hidden};})()");
 assert(feedback.open&&feedback.ms<100,'Settings feedback exceeds 100ms under 4x CPU throttle');
 await evaluate("document.querySelector('#settings-button').scrollIntoView({block:'center'})");
 const target=await evaluate("(()=>{const r=document.querySelector('#settings-button').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
 await call('Input.dispatchMouseEvent',{type:'mousePressed',...target,button:'left',clickCount:1});
 await call('Input.dispatchMouseEvent',{type:'mouseReleased',...target,button:'left',clickCount:1});
 await sleep(200);
 const eventTiming=await evaluate('window.pressEvents');
 assert(eventTiming.every(e=>e.duration<100),'Measured press latency exceeds 100ms');
 writeFileSync('.ui-review/2026-12-10-team/interaction.json',JSON.stringify({settingsSynchronousFeedback:feedback,eventTiming,reducedMotion:true,escapeFocusReturn:true,cpuThrottle:4},null,2));

 await evaluate("document.querySelector('#settings').hidden=true");
 await call('Emulation.setCPUThrottlingRate',{rate:1});
 await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob('${png.toString('base64')}'),c=>c.charCodeAt(0))],'pasted.png',{type:'image/png'}));document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));})()`);
 await wait("document.querySelector('#pending img')!==null");await evaluate("document.querySelector('#composer').requestSubmit()");await wait("document.querySelector('#messages .user img')!==null");
 assert.equal(await evaluate("document.querySelector('#project').value"),'alpha');
 assert(await evaluate("document.querySelector('#repo-context').textContent.includes('alpha')"),'Actual repository scope must be visible');
 assert.equal(sent[0].body.chat,true);assert.equal(sent[0].body.attachments[0].name,'pasted.png');
 normalBusy=true;
 await evaluate("document.querySelector('#prompt').value='Make the header blue';document.querySelector('#prompt').dispatchEvent(new Event('input'));document.querySelector('#composer').requestSubmit()");
 await wait("document.querySelector('#messages').textContent.includes('Make the header blue')");assert.equal(sent[1].path,'/api/teams/t1/messages');
 await wait("document.querySelector('#live-progress')?.textContent.includes('Message sent')");
 assert.equal(await evaluate("document.querySelectorAll('.receipt').length"),2);
 const beforeCheck=sent.length;
 await evaluate("document.querySelector('#prompt').value='update?';document.querySelector('#composer').requestSubmit()");
 await wait("document.querySelector('#inspection').open && document.querySelector('#inspection-body').textContent.includes('Kiro')");
 assert.equal(sent.length,beforeCheck,'Checking progress must not send a steering prompt');
 await evaluate("document.querySelector('#dismiss').click()");
 assert(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),'Mobile chat overflows horizontally');
 assert(await evaluate("document.querySelector('#jump-latest').hidden"),'Short chat should not show a jump arrow');
 failNext=true;
 await evaluate("document.querySelector('#prompt').value='Keep this unsent draft';document.querySelector('#prompt').dispatchEvent(new Event('input'));document.querySelector('#composer').requestSubmit()");
 await wait("!document.querySelector('#error').hidden");
 assert.equal(await evaluate("document.querySelector('#prompt').value"),'Keep this unsent draft','Failed send must preserve draft');
 const errorShot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});writeFileSync('.ui-review/2026-12-10-team/failed-send-390.png',Buffer.from(errorShot.data,'base64'));
 await evaluate("document.querySelector('#prompt').value='';document.querySelector('#prompt').dispatchEvent(new Event('input'))");
 await evaluate("document.querySelector('#rounds').click();document.querySelector('#executor').value='cursor';document.querySelector('#executor').dispatchEvent(new Event('change'));document.querySelector('#mode').value='ask';document.querySelector('#passes').value='4';document.querySelector('#save-settings').click()");
 await wait("document.querySelector('#rounds').textContent.includes('Ask first · 1/4')");
 assert.deepEqual(sent.at(-1).body,{mode:'ask',max_passes:4,executor:'cursor',cursor_model:'cursor-model'});
 run={...run,pass:2,max_passes:2,status:'needs_attention',detail:'Review pass limit reached',updated_at:'2026-12-12T20:15:00Z'};
 await wait("!document.querySelector('#resume').hidden");
 await evaluate("document.querySelector('#resume').click();document.querySelector('#resume').click()");
 await wait("document.querySelector('#resume').hidden && document.querySelector('#rounds').textContent.includes('3/3')");
 assert(await evaluate("document.querySelector('#error').hidden && !document.querySelector('#stop').hidden && !document.querySelector('#status').textContent.includes('limit')"));
 assert.equal(sent.filter(r=>r.path==='/api/teams/t1/resume').length,1);
 run={...run,lead:'antigravity',status:'ready',updated_at:'2026-12-12T20:16:21Z'};
 await wait("!document.querySelector('#handoff').hidden");
 await evaluate("document.querySelector('#handoff').click()");
 await wait("document.querySelector('#prompt').placeholder.includes('Codex') && document.querySelector('#handoff').hidden");
 assert.deepEqual(sent.at(-1).body,{lead:'codex'});
 messages.push({id:'codex',role:'codex',text:'### Review results\n1. **Parser** handles empty input.\n2. **Tests** passed.\n---\n- A <script> tag stays text.',attachments:[]});
 await wait("document.querySelectorAll('.codex li strong').length===2");
 assert(await evaluate("!document.querySelector('.codex script') && !!document.querySelector('.codex hr')"));
 messages.push({id:'table',role:'agy',text:'### Workspace changes\n| Problem | Improvement |\n|---|---|\n| Duplicate commands | **One** expandable group |\n| Raw usage JSON | Token summary next to the composer |\n| A\\|B | `a|b` |\n\nProject | Agent | Result | Tests\n---|---|---|---:\nCompanion | AGY | Passed | 55',attachments:[]});
 await wait("document.querySelectorAll('#messages table').length===2");
 assert(await evaluate("document.querySelector('#messages td strong').textContent==='One' && document.querySelector('#messages td code').textContent==='a|b'"));
 assert(await evaluate("document.querySelector('.reply-table').scrollWidth===document.querySelector('.reply-table').clientWidth && document.querySelectorAll('.reply-table')[1].scrollWidth>document.querySelectorAll('.reply-table')[1].clientWidth"));
 assert(await evaluate("document.documentElement.scrollWidth<=innerWidth"));
 writeFileSync('/tmp/team-review-example.png',Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
 for(let i=0;i<14;i++)messages.push({id:'long-'+i,role:'agy',text:('Earlier update '+i+'\n').repeat(8),attachments:[]});
 await wait("document.querySelector('#messages').textContent.includes('Earlier update 13')");
 await evaluate('window.scrollTo(0,0)');
 await wait("!document.querySelector('#jump-latest').hidden");
 const jumpBox=await evaluate("(()=>{const b=document.querySelector('#jump-latest').getBoundingClientRect(),c=document.querySelector('#composer').getBoundingClientRect();return {top:b.top,bottom:b.bottom,width:b.width,height:b.height,composerTop:c.top,viewport:innerHeight};})()");
 assert(jumpBox.top>=0&&jumpBox.bottom<=jumpBox.composerTop+1&&jumpBox.bottom<=jumpBox.viewport,'Jump arrow must be visible above the composer');
 assert(jumpBox.width>=44&&jumpBox.height>=44,'Jump arrow needs a usable touch target');
 const jumpShot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});writeFileSync('/tmp/companion-team-jump.png',Buffer.from(jumpShot.data,'base64'));

 messages.push({id:'while-reading',role:'agy',text:'New reply while reading older messages',attachments:[]});
 await wait("document.querySelector('#messages').textContent.includes('New reply while reading older messages')");
 assert.equal(await evaluate('window.scrollY'),0,'Incoming replies must not pull a reader down');
 await evaluate("document.querySelector('#jump-latest').click()");
 await wait("document.querySelector('#jump-latest').hidden");
 assert(await evaluate('document.scrollingElement.scrollHeight-window.scrollY-window.innerHeight<180'),'Jump arrow must reach the latest content');

 pendingApproval=true;
 await wait("document.querySelector('#approvals .approval')!==null");
 assert(await evaluate("document.querySelector('#approvals button').getBoundingClientRect().bottom<=innerHeight"));
 pendingApproval=false;
 await wait("!document.querySelector('#approvals .approval')");
 await evaluate("document.querySelector('#activity').open=true");
 await sleep(150);
 const before=await evaluate("window.scrollY");
 await evaluate("document.querySelector('#members button').click()");
 await wait("document.querySelectorAll('#inspection-body table').length===30");
 await evaluate("document.querySelector('#inspection-latest').click()");
 assert(await evaluate("document.querySelector('#inspection-body').scrollTop>1000 && document.querySelector('#dismiss').getBoundingClientRect().top>=0 && document.querySelector('#dismiss').getBoundingClientRect().bottom<=innerHeight"));
 writeFileSync('/tmp/ux-transcript.png',Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
 await evaluate("document.querySelector('#dismiss').click()");
 await wait("!document.querySelector('#inspection').open");
 assert.equal(await evaluate('window.scrollY'),before);
 await evaluate("document.querySelector('#activity').open=false");
 await call('Emulation.setDeviceMetricsOverride',{width:1280,height:850,deviceScaleFactor:1,mobile:false});
 await evaluate("document.querySelector('.reply-table').scrollIntoView({block:'center'})");
 await sleep(250);
 writeFileSync('/tmp/ux-team-desktop.png',Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
 await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
 const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});writeFileSync('/tmp/companion-team-chat.png',Buffer.from(shot.data,'base64'));writeFileSync('.ui-review/2026-12-10-team/conversation-390.png',Buffer.from(shot.data,'base64'));
 // Rapid selection, slow activity and late replies must never block the visible conversation.
 await evaluate("runs.push(...['slow','fast'].map(id=>({...currentRun,id,title:id+' chat'})));renderThreads();select('slow')");
 assert(await evaluate("document.querySelector('#empty').hidden && !document.querySelector('#chat-loading').hidden && !document.querySelector('#messages').children.length"));
 await evaluate("select('fast')");
 await wait("document.querySelector('#messages').textContent.includes('fast conversation')");
 assert(await evaluate("!document.querySelector('#members').children.length"),'Chat should paint before the member request finishes');
 await sleep(700);
 assert(await evaluate("document.querySelector('#messages').textContent.includes('fast conversation')"),'Old response replaced current chat');
 const elapsed=await evaluate("(()=>{select('slow');const start=performance.now();select('fast');if(!document.querySelector('#messages').textContent.includes('fast conversation') || !document.querySelector('#empty').hidden)throw Error('Cache miss');document.querySelector('#messages').getBoundingClientRect();return performance.now()-start})()");
 console.log('Cached conversation visible synchronously in',elapsed,'ms');
 await evaluate("select('t1')");
 assert(await evaluate("document.querySelector('#messages').textContent.includes('Earlier update 13')"),'Long conversation should open synchronously');
 await call('Runtime.evaluate',{expression:"document.querySelector('#voice-mic').click()",userGesture:true});
 await wait("document.querySelector('#voice-preview').value==='Fix parser'");
 await evaluate("document.querySelector('#voice-stop').click()");
 await wait("document.querySelector('#prompt').value==='Fix parser'");
 assert.equal(await evaluate("document.querySelector('#prompt').value"),'Fix parser');
 await evaluate("document.querySelector('#prompt').value=''");
 await call('Page.navigate',{url:`http://127.0.0.1:${port}/`});await wait("document.querySelector('#prompt-input')!==null");await sleep(600);
 await wait("document.querySelector('#session-usage').textContent.includes('225') && document.querySelector('#session-usage').textContent.includes('$0.5000')");
 await wait("document.querySelector('#usage-list').textContent.includes('Amazon Bedrock') && document.querySelector('#usage-list').textContent.includes('This chat')");
 await call('Runtime.evaluate',{expression:"document.querySelector('#voice-mic').click()",userGesture:true});
 await wait("document.querySelector('#voice-preview').value==='Fix parser'");
 await evaluate("document.querySelector('#voice-stop').click()");
 await wait("document.querySelector('#prompt-input').value==='Fix parser'");
 assert.equal(await evaluate("document.querySelector('#prompt-input').value"),'Fix parser');
 await evaluate("document.querySelector('#prompt-input').value=''");
 assert.equal(await evaluate("document.querySelectorAll('.action-log details').length"),1);
 assert(await evaluate("!document.body.innerText.includes('private-thread') && !document.querySelector('.action-log').innerText.includes('running')"));
 await wait("document.querySelector('.msg-assistant strong')!==null");
 await wait("document.querySelector('.msg-assistant table')!==null");
 await evaluate("document.querySelector('#workspace-tools').click();document.querySelector('#tab-approvals').click()");
 assert(await evaluate("!document.querySelector('#panel-approvals').hidden && !document.querySelector('#back-chat').hidden"));
 await evaluate("document.querySelector('#approvals-container').style.minHeight='2000px';document.querySelector('#panel-approvals').scrollTop=1500");
 assert(await evaluate("document.querySelector('#panel-approvals').scrollTop>0 && document.querySelector('#back-chat').getBoundingClientRect().top>0 && document.querySelector('#back-chat').getBoundingClientRect().left<60"));
 await evaluate("document.querySelector('#back-chat').click()");
 assert(await evaluate("!document.querySelector('#panel-chat').hidden"));
 await evaluate("document.querySelector('#permission-link').click()");
 await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
 assert(await evaluate("!document.querySelector('#panel-chat').hidden"));
 await evaluate("document.querySelector('#approvals-container').style.minHeight='';document.querySelector('#permission-link').click()");
 await evaluate("[...document.querySelectorAll('#approvals-container button')].find(b=>b.textContent.trim()==='Ask').click()");
 await wait("!document.querySelector('#panel-chat').hidden && document.querySelector('#permission-link').textContent.includes('Ask')");
 writeFileSync('/tmp/individual-example.png',Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
 await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob('${png.toString('base64')}'),c=>c.charCodeAt(0))],'regular-chat.png',{type:'image/png'}));document.querySelector('#prompt-input').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));})()`);
 await wait("document.querySelector('#composer-files').textContent.includes('regular-chat.png')");
 const plain=await evaluate("(()=>{const d=new DataTransfer();d.setData('text/plain','hello');const e=new ClipboardEvent('paste',{clipboardData:d,cancelable:true});document.querySelector('#prompt-input').dispatchEvent(e);return !e.defaultPrevented;})()");assert(plain,'Plain text paste was prevented');
 legacy=true;await call('Page.navigate',{url:`http://127.0.0.1:${port}/team.html`});
 await wait("document.querySelector('#messages').textContent.includes('updating the UI')");
 await wait("document.querySelector('#members').textContent.includes('Implementing clipboard support')");
 assert(await evaluate("!document.querySelector('#live-progress').hidden"),'Live progress should remain visible while steering');
 assert(await evaluate("document.querySelector('#activity').open"),'Live activity should be visible during a pending update');
 assert(await evaluate("document.querySelector('#send').disabled"),'Do not send to a missing chat route');
 assert(await evaluate("document.querySelector('#error').hidden"),'Do not hide active agents behind a restart error');
 console.log('PASS: chat/image paste/steering/text paste; pending-update fallback shows live AGY and Kiro activity.');
}finally{socket?.close();chrome.kill('SIGTERM');server.closeAllConnections();server.close();}
