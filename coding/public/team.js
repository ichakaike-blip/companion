'use strict';
const $ = (id) => document.getElementById(id);
let csrf='',selected=null,ready=false,sending=false,configLoading=false;
let pending=[],runs=[],lastMessages='',lastActivity='',backendAvailable=false;
async function checkBackend(){try{const r=await fetch('/health/features',{cache:'no-store'});if(!r.ok)return false;const d=await r.json();return d.teamChat===true&&d.teamChatVersion>=1;}catch{return false;}}
const active=['working','reviewing','fixing'];
const renderMarkdown = window.makeReplyRenderer(window.replyElement, async text=>{
  try {await navigator.clipboard.writeText(text);} catch {error(new Error('Clipboard unavailable. Select the code to copy it.'));}
});
const modelFields = {'agy-model':'agy_model','kiro-model':'kiro_model','cursor-model':'cursor_model','codex-model':'codex_model'};
let currentRun;
let historyKey='';
const drafts=new Map();
function resizePrompt(){
  const prompt=$('prompt');
  prompt.style.height='auto';
  prompt.style.height=Math.min(160,Math.max(44,prompt.scrollHeight))+'px';
}
function rail(open){
  const panel=$('thread-rail');
  panel.classList.toggle('opened',open);
  $('rail-scrim').hidden=!open;
  $('show-rail').setAttribute('aria-expanded',String(open));
  panel.inert=!open && innerWidth<900;
  if(open)$('search-runs').focus();
}
$('show-rail').onclick=()=>rail(true);
$('close-rail').onclick=$('rail-scrim').onclick=()=>rail(false);
$('mobile-new').onclick=()=>$('new-chat').click();
window.addEventListener('resize',()=>{
  if(innerWidth>=900)rail(false);
  else $('thread-rail').inert=$('rail-scrim').hidden;
});
rail(false);
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&!$('inspection').open && $('settings').hidden){
    rail(false);
    $('activity').open=false;
    $('usage-panel').open=false;
  }
});
for(const item of document.querySelectorAll('.starters button')){
  item.onclick=()=>{
    if(!$('prompt').value)$('prompt').value=['Explain the structure of this project and where to start.','Help me plan the following change: ','Review my current changes with Codex and flag regressions.'][[...item.parentElement.children].indexOf(item)];
    $('prompt').focus();resizePrompt();updateSend();
  };
}
function renderThreads(){
  const query=$('search-runs').value.toLowerCase().trim();
  const list=$('run-list');
  list.replaceChildren();
  for(const r of runs){
    if(![r.title,r.project].join(' ').toLowerCase().includes(query))continue;
    const row=button('',()=>select(r.id));
    row.className='thread';row.dataset.id=r.id;
    const warm=()=>prefetch(r.id);
    row.addEventListener('pointerenter',warm);
    row.addEventListener('focus',warm);
    row.addEventListener('pointerdown',warm);
    row.setAttribute('aria-current',String(selected===r.id));
    row.append(node('strong',r.title||r.project),node('small',[r.project,r.status?.replaceAll('_',' ')].filter(Boolean).join(' · ')));
    list.append(row);
  }
  if(!list.childNodes.length)list.append(node('p',query?'No matching chats':'No chats yet'));
}
$('search-runs').oninput=renderThreads;
function updateHistory(value){
  const key=JSON.stringify(runs.map(r=>[r.id,r.title,r.project,r.status]));
  if(historyKey!==key){
    historyKey=key;renderThreads();
    $('history').replaceChildren(new Option('New conversation',''),...runs.map(r=>new Option(r.title,r.id)));
  }
  if($('history').value!==value)$('history').value=value;
}
function summarizeAction(title){
  const command=String(title).replace(/^\$ (?:\/[^ ]+\/)?(?:ba)?sh -lc ['"]?/,'').replace(/^cd [^;&]+(?:;|&&)\s*/,'');
  if(/^(?:rg|grep|find) /.test(command))return 'Searching project files';
  if(/^(?:sed|head|tail|cat|ls) /.test(command))return 'Inspecting project files';
  if(/^(?:npm (?:run )?test|flutter test|pytest|vitest)/.test(command))return 'Running tests';
  return command.slice(0,110);
}

function loadSettings(run) {
  $('mode').value = run?.mode ?? 'edits';
  $('passes').value = String(Math.min(5,run?.max_passes ?? 2));
  $('worktree').checked = !run || Boolean(run.branch);
  $('worktree').disabled = !!run;
  $('settings-heading').textContent = run?'Conversation settings':'New chat settings';
  $('save-settings').textContent = run?'Apply to this chat':'Done';
  $('executor').value=run?.executor || 'kiro';
  showExecutor();
  for (const [id,key] of Object.entries(modelFields)) {
    const value=run?.[key] || $(id).dataset.initial;
    if(value && ![...$(id).options].some(o=>o.value===value)) $(id).append(new Option(value,value));
    if(value) $(id).value=value;
  }
}
const pendingActions=new Set();
function older(run,known){
  return run && run.id===known?.id && run.updated_at<known.updated_at;
}
function syncRun(run) {
  if(older(run,currentRun))return;
  if(run && (currentRun?.id!==run.id || currentRun.status!==run.status || currentRun.pass!==run.pass)){
    if($('live-progress'))$('live-progress').hidden=true;
    $('status').textContent=run.detail||run.status.replaceAll('_',' ');
    $('stop').hidden=!active.includes(run.status);
  }
  for(const action of ['resume','review','handoff'])$(action).disabled=pendingActions.has(run?.id);
  const index=run ? runs.findIndex(r=>r.id===run.id) : -1;
  if(index>=0 && !older(run,runs[index])){
    const changed=runs[index].status!==run.status;
    runs[index]=run;
    if(changed)updateHistory(selected);
  }
  currentRun=run;
  $('topic-title').textContent=run?.title||'Team workspace';
  $('topic-title').title=run?.title||'New chat';
  for(const row of $('run-list').children)if(row.dataset.id)row.setAttribute('aria-current',String(row.dataset.id===run?.id));
  const busy=active.includes(run?.status);
  const direct=run?.lead==='codex';
  $('handoff').hidden=!run?.lead || busy || !backendAvailable;
  $('handoff').textContent=direct?'Continue with AGY':'Continue with Codex';
  $('handoff').title='Start work now in this checkout with the same permissions. Future messages go to the selected agent.';
  $('prompt').placeholder=direct?'Message Codex…':'Message AGY…';
  $('review').hidden=!run || busy || !backendAvailable;
  $('resume').hidden=!['needs_attention','interrupted','cancelled'].includes(run?.status);
  $('rounds').textContent=run ? ({auto:'Full trust',ask:'Ask first',edits:'Allow edits'}[run.mode]??'Settings')+(direct?' · Codex':' · '+(run.pass??1)+'/'+(run.max_passes??2)) : 'Settings';
  $('activity').hidden=!run;
}
function openSettings(){
  $('settings-button').click();
}
$('rounds').onclick=openSettings;
$('close-settings').onclick=()=>$('settings-button').click();
$('save-settings').onclick=async()=>{
  const id=selected;
  const save=$('save-settings');
  try{
    save.disabled=true;
    $('settings-error').textContent='';
    if(id){
      const changes={};
      if($('executor').value!==(currentRun.executor||'kiro')) changes.executor=$('executor').value;
      for(const [field,key] of Object.entries(modelFields)) if(!$(field).parentElement.hidden && $(field).value && $(field).value!==currentRun[key]) changes[key]=$(field).value;
      if($('mode').value!==currentRun.mode) changes.mode=$('mode').value;
      if(Number($('passes').value)!==Math.min(5,currentRun.max_passes)) changes.max_passes=Number($('passes').value);
      const {run}=await api('POST','teams/'+id+'/settings',changes);
      if(selected!==id)return;
      syncRun(run);
    }
    $('settings').hidden=true;
    $('settings-button').setAttribute('aria-expanded','false');
    $('rounds').focus();
    error(null);
    await refresh();
  }catch(e){$('settings-error').textContent=e.message;}finally{save.disabled=false;}
};
for(const action of ['review','resume','handoff']) $(action).onclick=async()=>{
  const id=selected,version=selection;
  if(!id||pendingActions.has(id))return;
  pendingActions.add(id);
  $('handoff').disabled=$('resume').disabled=$('review').disabled=true;
  error(null);
  refreshToken=null;
  reads.delete(id);
  let failure;
  try{
    const {run}=await api('POST','teams/'+id+'/'+action,action==='handoff'?{lead:currentRun.lead==='codex'?'antigravity':'codex'}:{});
    if(selected===id)syncRun(run);
  }catch(e){failure=e;}
  finally{
    pendingActions.delete(id);
    reads.delete(id);
    if(selected===id){
      // A second tab may have resumed the run. Reconcile before reporting a conflict.
      if(failure){
        try{
          const {run}=await api('GET','teams/'+id+'/chat');
          if(selected===id)syncRun(run);
        }catch{}
      }
      if(selected===id){
        $('handoff').disabled=$('resume').disabled=$('review').disabled=pendingActions.has(id);
        if(failure && selection===version && !(action==='resume' && active.includes(currentRun?.status)))error(failure);
        void refresh(true);
      }
    }
  }
};
let inspectionGeneration=0;
$('inspection-latest').onclick=()=>{
  const body=$('inspection-body');
  body.scrollTop=body.scrollHeight;
};
$('inspection').addEventListener('click',e=>{
  if(e.target!==$('inspection'))return;
  const r=e.target.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close();
});
async function inspectMember(s,changes){
  const generation=++inspectionGeneration;
  $('inspection-latest').hidden=false;
  $('inspection-latest').textContent=changes?'End ↓':'Latest ↓';
  const dialog=$('inspection'),body=$('inspection-body');
  $('inspection-title').textContent=(s.agent==='antigravity'?'AGY':s.agent==='kiro'?'Kiro':s.agent==='cursor'?'Cursor':'Codex')+(changes?' · Changes':' · Activity');
  body.textContent='Loading…';
  dialog.showModal();
  try {
    const data=await api('GET','sessions/'+s.id+(changes?'/diff':''));
    if(generation!==inspectionGeneration||!dialog.open)return;
    body.replaceChildren();
    if(changes){body.append(node('pre',data.diff||'No tracked changes.'));return;}
    const steps=new Map();
    let group=null;
    let reply='';
    const flush=()=>{if(reply.trim())body.append(renderMarkdown(reply));reply='';};
    for(const e of data.events??[]){
      const d=e.data??{};
      if(e.type==='assistant'){group=null;reply+=d.text??'';continue;}
      if(e.type==='error'){flush();body.append(node('p',d.message??d.text));}
      if(e.type!=='tool') continue;
      flush();
      const key=e.job_id+':'+(d.id??e.seq);
      const step=steps.get(key)??node('details');
      if(!steps.has(key)){
        if(!group){
          group=node('details');group.className='action-log';group.append(node('summary'));body.append(group);
        }
        steps.set(key,step);group.append(step);
        const count=group.children.length-1;
        group.firstChild.textContent=count+(count===1?' action':' actions');
      }
      step.replaceChildren(node('summary',[d.status,d.title].filter(Boolean).join(' · ')));
      if(d.detail)step.append(node('pre',String(d.detail)));
    }
    flush();
    if(!body.childNodes.length) body.textContent='No activity yet.';
  }catch(e){if(generation===inspectionGeneration)body.textContent=e.message;}
}
$('dismiss').onclick=()=>$('inspection').close();
syncRun(null);

function error(e){$('error').hidden=!e;$('error').textContent=e?.message??'';}
function node(tag,text){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;}
function button(text,fn){const b=node('button',text);b.type='button';b.onclick=()=>Promise.resolve().then(fn).catch(error);return b;}
async function api(method,path,body){const r=await fetch('/api/'+path,{method,...(method==='GET'?{cache:'no-store',signal:AbortSignal.timeout(20000)}:{}),headers:{...(body?{'Content-Type':'application/json'}:{}),...(method!=='GET'?{'X-CSRF-Token':csrf}:{})},...(body?{body:JSON.stringify(body)}:{})});const d=await r.json();if(r.status===404 && /\/(review|settings)$/.test(path))throw new Error('The workspace update will activate when running jobs finish. Your settings have not changed.');if(!r.ok)throw new Error(d.error??`HTTP ${r.status}`);return d;}
function updateSend(){$('send').disabled=!backendAvailable||sending||(!selected&&!ready)||(!$('prompt').value.trim()&&!pending.length);}
let teamAgents=[];
function showExecutor(){
  const executor=$('executor').value;
  for(const id of ['kiro','cursor']) $(id+'-model').parentElement.hidden=id!==executor;
  const required=['antigravity',executor,'codex'];
  const missing=required.filter(id=>!teamAgents.some(a=>a.id===id && a.available && a.models.length));
  ready=!missing.length;
  $('setup').textContent=ready?'Team accounts connected. Choose a model for each role.':
    missing.map(id=>teamAgents.find(a=>a.id===id)?.reason || id+' unavailable').join('\n');
  updateSend();
}
$('executor').onchange=showExecutor;
async function configuration(){
  if(configLoading)return;
  configLoading=true;
  try{
    const c=await api('GET','teams/config');
    teamAgents=c.agents;
    for(const [id,agent] of [['agy-model','antigravity'],['kiro-model','kiro'],['cursor-model','cursor'],['codex-model','codex']]){
      const a=teamAgents.find(x=>x.id===agent),old=$(id).value;
      $(id).replaceChildren();
      const option=$('executor').querySelector('option[value="'+agent+'"]');
      if(option)option.disabled=!a?.available||!a.models.length;
      if(!a)continue;
      for(const m of a.models) $(id).append(new Option(m.name,m.id));
      $(id).dataset.initial=a.defaultModel;
      $(id).value=a.models.some(m=>m.id===old)?old:a.defaultModel;
    }
    if(currentRun && $('settings').hidden) loadSettings(currentRun);
    showExecutor();
    if(!ready&&!selected){$('settings').hidden=false;$('settings-button').setAttribute('aria-expanded','true');}
  }finally{configLoading=false;}
}
function renderPending(){$('pending').replaceChildren();for(const f of pending){const chip=node('div');chip.className='file-chip';if(f.mime.startsWith('image/')){const im=node('img');im.src=`data:${f.mime};base64,${f.data}`;im.alt=f.name;chip.append(im);}chip.append(node('span',f.name),button('×',()=>{pending=pending.filter((x)=>x!==f);renderPending();}));$('pending').append(chip);}updateSend();}
let reading=Promise.resolve();
function addFiles(files){const target=pending;reading=reading.then(async()=>{for(const f of files){if(target.length>=6)throw new Error('Up to 6 files per message.');if(f.size>10*1024*1024)throw new Error('Each file must be under 10 MB.');if(target.reduce((s,x)=>s+x.bytes,0)+f.size>20*1024*1024)throw new Error('Attachments must total under 20 MB.');const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result).split(',')[1]);r.onerror=reject;r.readAsDataURL(f);});target.push({name:f.name||`pasted-${Date.now()}.png`,mime:f.type||'text/plain',data,bytes:f.size});renderPending();}}).catch((e)=>{error(e);renderPending();});return reading;}
$('attach').onclick=()=>$('files').click();$('files').onchange=()=>{addFiles([...$('files').files]);$('files').value='';};
$('prompt').addEventListener('paste',(e)=>{const images=[...(e.clipboardData?.items??[])].filter((x)=>x.kind==='file'&&x.type.startsWith('image/')).map((x)=>x.getAsFile()).filter(Boolean);if(!images.length)return;e.preventDefault();const text=e.clipboardData.getData('text/plain');if(text)$('prompt').setRangeText(text,$('prompt').selectionStart,$('prompt').selectionEnd,'end');addFiles(images);});
$('prompt').oninput=()=>{resizePrompt();updateSend();};$('prompt').onkeydown=(e)=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('composer').requestSubmit();}};
function updateJumpLatest(){const root=document.scrollingElement;$('jump-latest').hidden=!selected||!$('messages').children.length||!root||root.scrollHeight-root.scrollTop-root.clientHeight<=160;}
$('jump-latest').onclick=(event)=>window.scrollTo({top:document.scrollingElement.scrollHeight,behavior:event.detail===0||window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
window.addEventListener('scroll',updateJumpLatest,{passive:true});window.addEventListener('resize',updateJumpLatest);
const chatResize=new ResizeObserver(updateJumpLatest);chatResize.observe(document.body);chatResize.observe($('messages'));chatResize.observe($('composer'));
function renderMessages(messages){const signature=JSON.stringify(messages);if(signature===lastMessages)return;lastMessages=signature;const follow=!$('messages').children.length||window.innerHeight+window.scrollY>=document.body.scrollHeight-180;const existing=new Map([...$('messages').children].map((e)=>[e.dataset.id,e]));for(const m of messages){let row=existing.get(m.id);existing.delete(m.id);if(!row){row=node('article');row.dataset.id=m.id;row.className=`message ${m.role}`;row.append(node('span',m.role==='agy'?'AGY':m.role==='codex'?'Codex':m.role==='user'?'You':'Team'));row.firstChild.className='sender';
if(['agy','codex'].includes(m.role)){
  row.firstChild.classList.add('reply-byline');
  if(m.ts)row.firstChild.append(node('time',new Date(m.ts).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})));
  const copy=button('Copy',async()=>{
    await navigator.clipboard.writeText(row.lastText);
    copy.textContent='Copied';setTimeout(()=>copy.textContent='Copy',1600);
  });
  copy.className='reply-copy';row.firstChild.append(copy);
}
row.append(node('div'));$('messages').append(row);}if(row.lastText!==m.text){row.lastText=m.text;if(['agy','codex'].includes(m.role))row.children[1].replaceChildren(renderMarkdown(m.text));else row.children[1].textContent=m.text;}if(m.role==='user'&&!row.querySelector('.receipt')){const receipt=node('small',m.ts?new Date(m.ts).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'Sent');receipt.className='receipt';row.append(receipt);}for(const a of m.attachments??[]){if(row.querySelector(`[data-path="${CSS.escape(a.path)}"]`))continue;const item=a.kind==='image'?node('img'):node('span',a.name);item.dataset.path=a.path;if(a.kind==='image'){item.alt=a.name;item.src=`/api/teams/${selected}/image?path=${encodeURIComponent(a.path)}`;}row.append(item);}}for(const stale of existing.values())stale.remove();$('empty').hidden=messages.length>0;if(follow)window.scrollTo(0,document.body.scrollHeight);}
const legacyDetails=new Map();
function memberActive(s){return s.jobs.some(j=>['running','queued'].includes(j.status));}
async function loadDetails(team,liveOnly=false){
  await Promise.all(team.members.filter(s=>!liveOnly||memberActive(s)).map(async(s)=>{
    const cached=legacyDetails.get(s.id);
    if(cached&&Date.now()-cached.at<3000){s.liveDetail=cached.detail;return;}
    const detail=await api('GET',`sessions/${s.id}`);legacyDetails.set(s.id,{at:Date.now(),detail});s.liveDetail=detail;
  }));
}
async function legacyChat(team){
  await loadDetails(team);
  const events=team.members.filter(s=>s.agent==='antigravity').flatMap(s=>(s.liveDetail?.events??[]).map(e=>({...e,session:s.id}))).sort((a,b)=>String(a.ts??'').localeCompare(String(b.ts??''))||a.seq-b.seq);
  const messages=[];
  for(const e of events){if(!['user','assistant','error'].includes(e.type))continue;let text=String(e.data.text??e.data.message??'');if(e.type==='user'&&text.startsWith('You coordinate Companion Team run ')){if(messages.some(m=>m.role==='user'))continue;text=/User task:\n([\s\S]*?)\n\nFor frontend/.exec(text)?.[1]??team.run.prompt;}const role=e.type==='user'?'user':e.type==='assistant'?'agy':'system';const last=messages.at(-1);if(role==='agy'&&last?.role==='agy'&&last.job_id===e.job_id)last.text+=text;else if(text||e.data.attachments?.length)messages.push({id:`${e.session}:${e.seq}`,role,text,attachments:e.data.attachments??[],job_id:e.job_id});}
  return{run:team.run,messages};
}
// A quick check is a local read, including while the server is draining existing jobs.
async function checkProgress(id){
  const team=await api('GET','teams/'+id);
  if(id!==selected)return;
  const dialog=$('inspection'),body=$('inspection-body');
  $('inspection-title').textContent='Team status';
  $('inspection-latest').hidden=true;
  body.replaceChildren();
  body.append(node('p','Round '+(team.run.pass??1)+' of '+(team.run.max_passes??2)+' · '+team.run.status.replaceAll('_',' ')));
  const running=team.members.filter(memberActive);
  if(!running.length)body.append(node('p',team.run.detail||'No running jobs.'));
  for(const s of running){
    const name={antigravity:'AGY',kiro:'Kiro',cursor:'Cursor',codex:'Codex'}[s.agent]??s.agent;
    const card=node('section');
    const action=s.activity?.data?.title;
    const job=s.jobs.find(j=>['running','queued'].includes(j.status));
    card.append(node('strong',name+' · '+job.status),node('small',s.model));
    if(s.approvals.length)card.append(node('p','Waiting for approval · '+s.approvals[0].title));
    else card.append(node('p',action?summarizeAction(action):job.status==='queued'?'Waiting for a slot':'Working on your request'));
    if(s.activity?.ts)card.append(node('time','Last activity '+new Date(s.activity.ts).toLocaleTimeString()));
    body.append(card);
  }
  dialog.showModal();
}
function renderProgress(team,chat){
 let box=$('live-progress');if(!box){box=node('div');box.id='live-progress';box.className='live-progress';box.setAttribute('role','button');box.tabIndex=0;
 box.title='Check team status without interrupting the agents';
 box.onclick=()=>checkProgress(selected).catch(error);
 box.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();box.click();}};
 $('composer').prepend(box);}
 const running=team.members.filter(memberActive);
 box.hidden=!running.length;
 if(!running.length){
   $('activity-label').textContent='Team';
   if(['cancelled','interrupted','needs_attention'].includes(chat.run.status)){
     box.hidden=false;
     box.textContent=chat.run.detail||'Work stopped. Resume when ready.';
   }
   return;
 }
 const updates=running.map(s=>({agent:s.agent,event:s.activity??(s.liveDetail?.events??[]).filter(e=>['tool','assistant','error'].includes(e.type)).at(-1)})).filter(x=>x.event);
 updates.sort((a,b)=>String(b.event.ts??'').localeCompare(String(a.event.ts??'')));
 const latest=updates[0],last=chat.messages.at(-1);
 const prefix=last?.role==='user'?'Message sent · ':'';
 if(latest){const label=latest.agent==='antigravity'?'AGY':latest.agent==='kiro'?'Kiro':latest.agent==='cursor'?'Cursor':'Codex';const event=latest.event;const age=event.ts?Math.max(0,Math.floor((Date.now()-Date.parse(event.ts))/1000)):0;const work=event.type==='tool'?summarizeAction(event.data.title??'Working'):event.type==='error'?'Reported an error':'Preparing a reply';box.textContent=`${prefix}${label}: ${work} · updated ${age}s ago`;}
 else box.textContent=prefix+'Waiting for the agent’s next update…';
 $('activity-label').textContent=`Team · ${running.length} active`;
}
// Keep private history in this tab only. Share in-flight reads between hover and click.
const chatCache=new Map(), reads=new Map(), views=new Map();
let selection=0, refreshToken=null, listing=false, warmed=false;
function remember(map,key,value,limit){
  map.delete(key);
  map.set(key,value);
  while(map.size>limit)map.delete(map.keys().next().value);
}
function readChat(id){
  if(reads.has(id))return reads.get(id);
  const request=api('GET',`teams/${id}/chat`).then(chat=>{
    if(reads.get(id)===request)remember(chatCache,id,chat,8);
    return chat;
  }).finally(()=>{if(reads.get(id)===request)reads.delete(id);});
  reads.set(id,request);
  return request;
}
function prefetch(id){
  if(!backendAvailable||document.hidden||id===selected||chatCache.has(id)||reads.size>=3||navigator.connection?.saveData)return;
  return readChat(id).catch(()=>{});
}
async function refreshList(){
  if(listing||document.hidden)return;
  listing=true;
  try{
    const d=await api('GET','teams');
    runs=d.runs.map(r=>older(r,currentRun)?currentRun:r);
    const latest=runs.find(r=>r.id===selected);
    if(latest && (!currentRun || latest.updated_at>currentRun.updated_at)){
      syncRun(latest);
    }
    updateHistory(selected??'');
  }catch(e){if(!runs.length)error(e);}
  finally{listing=false;}
}
function showChat(chat){
  syncRun(chat.run);
  $('project').value=chat.run.project;
  $('repo-context').textContent=`Working in ${chat.run.project}${chat.run.cwd?' · '+chat.run.cwd:''}`;
  $('conversation').removeAttribute('aria-busy');
  $('chat-loading').hidden=true;
  renderMessages(chat.messages);
  $('empty').hidden=true;
  $('stop').hidden=!active.includes(chat.run.status);
  $('status').textContent=chat.run.status.replaceAll('_',' ');
}
async function refresh(force=false){
  if(document.hidden)return;
  const id=selected,version=selection;
  if(!id||pendingActions.has(id))return;
  if(refreshToken?.version===version&&!force)return;
  const token={version};
  refreshToken=token;
  const current=()=>refreshToken===token&&version===selection&&id===selected;
  try{
    if(!backendAvailable){
      backendAvailable=await checkBackend();
      if(!current())return;
      if(backendAvailable)error(null);
      updateSend();
    }
    // Fetch independently. A slow member transcript must never hold up the chat.
    const chatRead=backendAvailable?readChat(id):null;
    const details=api('GET',`teams/${id}`);
    details.catch(()=>{});
    const chat=chatRead?await chatRead:await legacyChat(await details);
    if(!current())return;
    if(older(chat.run,currentRun))return;
    showChat(chat);
    if(!warmed && backendAvailable){
      warmed=true;
      const recent=runs.filter(r=>r.id!==id).slice(0,4);
      setTimeout(async()=>{for(const r of recent)await prefetch(r.id);},100);
    }
    const team=await details;
    if(!current())return;
    if(backendAvailable&&!team.members.some(s=>s.activity))await loadDetails(team,true);
    if(!current())return;
    if(older(chat.run,currentRun))return;
    team.members.reverse().sort((a,b)=>Number(memberActive(b))-Number(memberActive(a)));renderProgress(team,chat);if(!backendAvailable)error(null);const workers=team.members.filter((s)=>['kiro','cursor'].includes(s.agent)&&s.jobs.some((j)=>['queued','running'].includes(j.status)));$('status').textContent=workers.length?('AGY · '+(workers[0].agent==='cursor'?'Cursor':'Kiro')+' is working'):chat.run.status==='working'?( /waiting|queued/.test(chat.run.detail||'') ? chat.run.detail : chat.run.lead==='codex'?'Codex is working':'AGY is working'):chat.run.status==='reviewing'||chat.run.status==='fixing'?'Codex is reviewing':chat.run.status==='needs_attention'?chat.run.detail:'Ready for your message';$('stop').hidden=!active.includes(chat.run.status);if(!backendAvailable)$('activity').open=true;$('hint').textContent=!backendAvailable?'Live view · messaging reconnects after the backend update':active.includes(chat.run.status)?chat.run.lead==='codex'?'Codex is leading. Send a message to steer the work.':'Send another message to steer AGY. Any obsolete worker task will be stopped.':'Images: paste or attach · Enter to send · Shift+Enter for a new line';const sig=JSON.stringify(team.members.map((s)=>({id:s.id,agent:s.agent,model:s.model,jobs:s.jobs.map((j)=>j.status),approvals:s.approvals,latest:s.activity?.seq??s.liveDetail?.events?.at(-1)?.seq})));if(sig!==lastActivity){lastActivity=sig;$('members').replaceChildren();$('approvals').replaceChildren();for(const s of team.members){const row=node('div');row.append(node('strong',({antigravity:'AGY · Lead',kiro:'Kiro · Worker',cursor:'Cursor · Worker',codex:'Codex · Review'})[s.agent]+' · '+(s.jobs.at(-1)?.status??'idle')),node('small',s.model));row.className='member';if(s.activity?.data?.title)row.append(node('p',summarizeAction(s.activity.data.title)));if(s.liveDetail){const events=s.liveDetail.events??[];const latest=events.filter((e)=>e.type==='tool').at(-1);if(latest)row.append(node('p',latest.data.title??''));const reply=events.filter((e)=>e.type==='assistant').map((e)=>e.data.text??'').join('');if(reply){row.append(renderMarkdown(reply.slice(-1200)));}}if(s.activity?.ts)row.append(node('time',new Date(s.activity.ts).toLocaleString()));row.append(button('Transcript',()=>inspectMember(s,false)),button('Changes',()=>inspectMember(s,true)));$('members').append(row);for(const a of s.approvals){const box=node('div');box.className='approval';
const request=node('details');request.append(node('summary',a.title),node('pre',a.detail));
box.append(node('strong','Approval requested · '+s.agent),request);for(const[label,decision]of[['Approve once','approve'],['Deny','deny']])box.append(button(label,async()=>{await api('POST',`approvals/${a.id}`,{decision,session_id:s.id});await refresh();}));$('approvals').append(box);}}}updateSend();}
  catch(e){
    if(current()){
      if(!$('messages').children.length){
        $('status').textContent='Retrying conversation…';
        $('chat-loading').textContent='Retrying conversation…';
      }
      error(e);
    }
  }finally{
    if(current()){refreshToken=null;updateJumpLatest();}
  }
}
let usageLoading=false,lastUsageAt=0;
function usd(value){return '$'+Number(value??0).toFixed(4);}
function costLabel(metric){return !metric?.samples?'No tokens reported':(metric.unpriced?'Known cost '+usd(metric.usd)+' + unpriced usage':usd(metric.usd));}
async function refreshUsage(fresh=false){
 if(usageLoading||document.hidden)return;const target=selected;
 usageLoading=true;
 try{
  const query=new URLSearchParams();if(selected)query.set('team',selected);if(fresh)query.set('fresh','1');
  const d=await api('GET','teams/usage?'+query);if(target!==selected)return;lastUsageAt=Date.now();
  const panel=$('team-usage');panel.replaceChildren();
  const gpt=node('section');gpt.className='usage-card';gpt.append(node('h3','GPT · Amazon Bedrock'),node('div',costLabel(d.gpt.month)));gpt.children[1].className='cost';gpt.append(node('p','Estimated this month (UTC)'),node('p','Today: '+costLabel(d.gpt.today)));
  if(d.gpt.conversation)gpt.append(node('p','This chat: '+costLabel(d.gpt.conversation)));
  gpt.append(node('p',`${Number(d.gpt.month.input).toLocaleString()} input · ${Number(d.gpt.month.output).toLocaleString()} output tokens`));
  if(d.gpt.unreportedJobs)gpt.append(node('p',`${d.gpt.unreportedJobs} GPT job(s) have no token report.`));
  if(d.gpt.month.partial)gpt.append(node('p','Some earlier tokens could not be recovered.'));
  if(d.gpt.models?.length){
    gpt.append(node('h4','All recorded usage'));
    for(const model of d.gpt.models)gpt.append(node('p',model.model.replace(/^(global\.|us\.)?openai\./,'')+' · '+usd(model.usd)));
  }
  gpt.append(node('p',d.gpt.note));const source=node('a','AWS pricing');source.href='https://aws.amazon.com/bedrock/pricing/';source.target='_blank';source.rel='noopener noreferrer';gpt.append(source);
  if(d.gpt.models?.some(m=>m.model.endsWith('gpt-6.3-astra'))){
    const link=node('a','Astra 6.3 rates');
    link.href='https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html';
    link.target='_blank';link.rel='noopener noreferrer';gpt.append(' · ',link);
  }
  panel.append(gpt);
  for(const id of ['antigravity','kiro','cursor']){const a=d.usage.find(x=>x.agent===id);const card=node('section');card.className='usage-card';card.append(node('h3',(id==='kiro'?'Kiro':id==='cursor'?'Cursor':'AGY')+(a?.plan?' · '+a.plan:'')));if(a?.account)card.append(node('p',a.account));if(!a?.ok)card.append(node('p',a?.error??'Usage unavailable'));for(const meter of a?.meters??[]){card.append(node('p',meter.label+(meter.usedPercent===null?'':` · ${meter.usedPercent}% used`)));if(meter.usedPercent!==null){const progress=node('progress');progress.max=100;progress.value=meter.usedPercent;progress.setAttribute('aria-label',meter.label);card.append(progress);}if(meter.detail)card.append(node('p',meter.detail));if(meter.resetsAt)card.append(node('p','Resets '+new Date(meter.resetsAt).toLocaleString()));}if(a?.note)card.append(node('p',a.note));panel.append(card);}
  const percent=(id)=>{const a=d.usage.find(x=>x.agent===id),p=a?.meters?.[0]?.usedPercent;return typeof p==='number'?p+'% used':'unavailable';};
  $('usage-summary').textContent=`Usage · GPT ${costLabel(d.gpt.month)} this month · AGY ${percent('antigravity')} · Kiro ${percent('kiro')} · Cursor ${percent('cursor')}`;
 }catch(e){$('usage-summary').textContent='Usage · waiting for the backend update';$('team-usage').textContent=e.message;}
 finally{usageLoading=false;if(target!==selected)refreshUsage();}
}
$('refresh-team-usage').onclick=()=>refreshUsage(true);
$('usage-panel').addEventListener('toggle',()=>{if($('usage-panel').open)refreshUsage();});
setInterval(()=>{if(Date.now()-lastUsageAt>($('usage-panel').open?15000:60000))refreshUsage();},5000);
const mic=$('voice-mic'),review=$('voice-review'),voiceStatus=$('voice-status'),preview=$('voice-preview'),stopVoice=$('voice-stop');
let recording;
function releaseVoice(r){clearTimeout(r.timer);r.stream?.getTracks().forEach(track=>track.stop());if(r.context&&r.context.state!=='closed')void r.context.close();}
function cancelVoice(){const r=recording;recording=null;if(review.open)review.close();if(!r)return;releaseVoice(r);if(r.id&&!r.result)r.call('cancel').catch(()=>{});}
function failVoice(r,err){if(recording!==r)return;cancelVoice();error(err);}
review.oncancel=cancelVoice;
$('voice-cancel').onclick=cancelVoice;
window.addEventListener('pagehide',cancelVoice);
document.addEventListener('visibilitychange',()=>{if(document.hidden&&recording&&!recording.result)cancelVoice();});
function insertVoice(r){const input=$('prompt');if(r.scope===(selected||'draft')&&r.result.transcript.trim()){input.value=(input.value?input.value+'\n':'')+r.result.transcript.trim();input.dispatchEvent(new Event('input'));}cancelVoice();input.focus();}
mic.onclick=async()=>{
  if(recording)return;
  if(!navigator.mediaDevices?.getUserMedia)return error(new Error('Use HTTPS to enable microphone access.'));
  const r=recording={scope:selected||'draft',sequence:0,pending:Promise.resolve()};
  r.call=(action,extra={})=>api('POST',`teams/${r.scope}/voice`,{action,id:r.id,...extra});
  voiceStatus.textContent='Allow microphone access to dictate';
  r.timer=setTimeout(()=>failVoice(r,Error('Microphone or connection timed out. Try again.')),20000);
  preview.value='';preview.readOnly=true;stopVoice.hidden=true;review.showModal();
  try{
    r.context=new AudioContext({sampleRate:16000});
    await r.context.resume();
    if(recording!==r)return;
    r.stream=await navigator.mediaDevices.getUserMedia({audio:true});
    if(recording!==r)return releaseVoice(r);
    await r.context.audioWorklet.addModule('/voice-worklet.js');
    if(recording!==r)return;
    clearTimeout(r.timer);
    r.pending=r.call('start').then(({id})=>{r.id=id;if(recording!==r)return r.call('cancel');}).catch(err=>failVoice(r,err));
    const node=new AudioWorkletNode(r.context,'voice-pcm');
    node.port.onmessage=({data})=>{
      if(recording!==r)return;
      if(!data)releaseVoice(r);else r.lastAudio=Date.now();
      r.pending=r.pending.then(async()=>{
        if(recording!==r)return;
        if(data){const audio=btoa(String.fromCharCode(...new Uint8Array(data.buffer)));const part=await r.call('audio',{sequence:r.sequence++,audio});if(recording===r&&part.text&&preview.value!==part.text)preview.value=part.text;}
        else{r.result=await r.call('finish');if(recording!==r)return;insertVoice(r);}
        preview.scrollTop=preview.scrollHeight;
      }).catch(err=>failVoice(r,err));
    };
    r.context.createMediaStreamSource(r.stream).connect(node).connect(r.context.destination);
    voiceStatus.textContent='Listening…';stopVoice.hidden=false;
    stopVoice.onclick=()=>{clearTimeout(r.timer);stopVoice.hidden=true;voiceStatus.textContent='Transcribing…';node.port.postMessage('flush');};
    const start=r.lastAudio=Date.now();
    r.timer=setInterval(()=>{const now=Date.now();if(now-r.lastAudio>6000)return failVoice(r,Error('No microphone audio. Check access and retry.'));if(!r.id&&now-start>10000)return failVoice(r,Error('Voice connection timed out.'));if(now-start>=1795000)stopVoice.click();},500);
  }catch(err){failVoice(r,err);}
};
document.addEventListener('keydown',event=>{
  if(!(event.altKey&&event.code==='KeyM')||event.repeat||!$('settings').hidden||$('inspection').open)return;
  event.preventDefault();
  if(!recording)mic.click();else if(!stopVoice.hidden)stopVoice.click();
});
function select(id){
  if(sending){updateHistory(selected??'');return;}
  if(id && id===selected){rail(false);return;}
  if(recording)cancelVoice();
  if(selected && lastMessages){
    // Retain rendered Markdown and image nodes for fast back-and-forth switching.
    const fragment=document.createDocumentFragment();
    const y=window.scrollY;
    fragment.append(...$('messages').childNodes);
    remember(views,selected,{fragment,signature:lastMessages,y},3);
  }
  selection++;
  drafts.set(selected,{text:$('prompt').value,files:pending});
  selected=id||null;
  rail(false);
  $('status').textContent='New chat';
  $('history').value=id||'';
  const draft=drafts.get(selected);
  pending=draft?.files??[];
  $('prompt').value=draft?.text??'';
  resizePrompt();renderPending();error(null);
  const run=runs.find(r=>r.id===selected);
  syncRun(run);loadSettings(currentRun);
  $('settings').hidden=true;
  $('settings-button').setAttribute('aria-expanded','false');
  $('activity').open=false;$('usage-panel').open=false;
  lastMessages='';lastActivity='';
  if($('live-progress'))$('live-progress').hidden=true;
  $('repo-context').textContent='';
  $('messages').replaceChildren();$('members').replaceChildren();$('approvals').replaceChildren();
  $('empty').hidden=!!selected;
  $('chat-loading').hidden=!selected;
  $('chat-loading').textContent='Opening conversation…';
  $('conversation').setAttribute('aria-busy',String(!!selected));
  $('project').disabled=!!selected;
  if(run)$('project').value=run.project;
  $('stop').hidden=!active.includes(run?.status);
  if(selected){
    $('status').textContent='Opening conversation…';
    const view=views.get(selected);
    if(view){
      views.delete(selected);
      $('messages').append(view.fragment);
      lastMessages=view.signature;
      $('status').textContent=run?.status?.replaceAll('_',' ')??'Refreshing…';
      $('chat-loading').hidden=true;
      $('conversation').removeAttribute('aria-busy');
      window.scrollTo(0,view.y);
    }
    const cached=chatCache.get(selected);
    if(cached)showChat({...cached,run:run??cached.run});
    void refresh();
  }else window.scrollTo(0,0);
  updateJumpLatest();updateSend();refreshUsage();
}
$('inspection').addEventListener('close',()=>{$('inspection-body').replaceChildren();});
$('history').onchange=()=>select($('history').value);$('new-chat').onclick=()=>select(null);$('settings-button').onclick=()=>{if($('settings').hidden&&selected)loadSettings(currentRun);$('settings-error').textContent='';$('settings').hidden=!$('settings').hidden;$('settings-button').setAttribute('aria-expanded',String(!$('settings').hidden));if(!$('settings').hidden){$('settings').scrollTop=0;$('refresh-config').focus();}else $('settings-button').focus();};
$('settings').addEventListener('keydown',(e)=>{if(e.key==='Escape'){$('settings').hidden=true;$('settings-button').setAttribute('aria-expanded','false');$('settings-button').focus();}});$('refresh-config').onclick=()=>configuration().catch(error);
$('stop').onclick=async()=>{try{await api('POST',`teams/${selected}/cancel`,{});await refresh();}catch(e){error(e);}};
$('composer').onsubmit=async(e)=>{e.preventDefault();await reading;if(sending||(!$('prompt').value.trim()&&!pending.length)||(!selected&&!ready))return;sending=true;updateSend();error(null);const files=pending.slice(),text=$('prompt').value;try{
  if(selected && active.includes(currentRun?.status) && !files.length && /^(?:\/?status|updates?|any updates?|status update|progress|how(?:'s| is) it going|what(?:'s| is) the status)[?!.]*$/i.test(text.trim())){
    await checkProgress(selected);
    if($('prompt').value===text){$('prompt').value='';resizePrompt();}
    return;
  }
  const payload={prompt:text,attachments:files.map(({name,mime,data})=>({name,mime,data}))};if(selected)await api('POST',`teams/${selected}/messages`,payload);else{const {run}=await api('POST','teams',{...payload,chat:true,project:$('project').value,agy_model:$('agy-model').value,executor:$('executor').value,[$('executor').value+'_model']:$($('executor').value+'-model').value,codex_model:$('codex-model').value,mode:$('mode').value,max_passes:Number($('passes').value),worktree:$('worktree').checked});drafts.delete(null);selected=run.id;syncRun(run);$('project').disabled=true;}if($('prompt').value===text){$('prompt').value='';resizePrompt();}pending=pending.filter((f)=>!files.includes(f));renderPending();reads.delete(selected);void refreshList();await refresh(true);window.scrollTo(0,document.body.scrollHeight);}catch(e){error(e);}finally{sending=false;updateSend();}};
(async()=>{
  const [b,available]=await Promise.all([api('GET','bootstrap'),checkBackend(),refreshList()]);
  csrf=b.csrf;
  backendAvailable=available;
  for(const p of b.projects.filter(p=>!p.external))$('project').append(new Option(p.name,p.id));
  if(!selected&&runs.length)select((runs.find(r=>active.includes(r.status))??runs[0]).id);
  else if(!selected){$('empty').hidden=false;$('chat-loading').hidden=true;}
  await configuration();refreshUsage();
})().catch(error);
setInterval(()=>refresh(),1000);
setInterval(refreshList,5000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshList();refresh();}});

for(const id of ['usage-panel','activity']) $(id).ontoggle=()=>{if($(id).open)$(id==='activity'?'usage-panel':'activity').open=false;};
