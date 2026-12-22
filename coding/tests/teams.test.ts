import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { JobRunner } from '../src/jobs.js';
import { Teams, reviewVerdict } from '../src/teams.js';
import { sessionRuntime, teamProfiles, type TeamProfiles } from '../src/team-profile.js';
import type { Adapter, TurnContext, TurnResult } from '../src/agents/types.js';
import { Delegations } from '../src/delegate.js';
import type { ModelCatalog } from '../src/agents/models.js';
let root:string,cwd:string,store:Store,runner:JobRunner,teams:Teams;
let holdWorker=false;
let failures=0;
let reviews:Array<(ctx:TurnContext)=>string|Promise<string>>,working:(ctx:TurnContext)=>Promise<TurnResult>;
const profile:TeamProfiles={description:{agyDataDir:'/team/agy',agyGeminiDir:'/team/gemini',bedrockRegion:'us-west-2',bedrockProfile:null},runtime:()=>({}),get:async(a)=>({available:true,models:[...(a==='kiro'?[{id:'amazon-ergo',name:'Ergo'}]:[]),{id:`${a}-small`,name:'Small'},{id:`${a}-large`,name:'Large'}],defaultModel:`${a}-large`,fetchedAt:Date.now()})};
const sleep=()=>new Promise((r)=>setTimeout(r,10));
async function waitFor(fn:()=>boolean){for(let i=0;i<200;i++){if(fn())return;await sleep();}throw new Error('Timed out');}
async function settle(){for(let i=0;i<200;i++){await teams.tick();const r=teams.list()[0]!;if(!['working','reviewing','fixing'].includes(r.status))return r;await sleep();}throw new Error('Team did not settle');}
function create(max_passes=2,chat=false,kiro_model='kiro-small'){return teams.create({project:'alpha',title:'Fix alpha',prompt:'Fix parser',cwd,branch:null,base:null,mode:'edits',agy_model:'antigravity-small',kiro_model,codex_model:'codex-small',max_passes},{chat});}
beforeEach(()=>{
 root=mkdtempSync(join(tmpdir(),'companion-team-'));cwd=join(root,'repo');mkdirSync(cwd);
 const git=(...a:string[])=>execFileSync('git',['-C',cwd,...a],{stdio:'ignore'});
 git('init','-q');git('config','user.email','test@example.com');git('config','user.name','Test');writeFileSync(join(cwd,'file.txt'),'original');git('add','.');git('commit','-qm','initial');
 store=new Store(join(root,'state.db'));holdWorker=false;failures=0;reviews=[()=> 'No findings.\nTEAM_REVIEW: PASS'];working=async(c)=>{c.text('Implemented and tested');return {status:'completed'};};
 const adapter=(id:Adapter['id']):Adapter=>({id,name:id,run:async(c)=>{if(id==='antigravity')return working(c);if(id==='kiro'||id==='cursor'){if(failures>0){failures--;return {status:"failed",error:"Internal error"};}if(holdWorker)await new Promise<void>((resolve)=>c.signal.addEventListener('abort',()=>resolve(),{once:true}));c.text('Worker done');return {status:'completed'};}c.text(await (reviews.shift()??(()=>'TEAM_REVIEW: PASS'))(c));return {status:'completed'};}});
 runner=new JobRunner(store,{antigravity:adapter('antigravity'),kiro:adapter('kiro'),cursor:adapter('cursor'),codex:adapter('codex')},{maxJobs:2,agentPath:process.env.PATH!,emulatorLock:join(root,'lock'),assertCwd:(x)=>x,actionAllowed:(s,k,command)=>teams.actionAllowed(s,k,command),waitForAction:(s,k,command,signal)=>teams.waitForAction(s,k,command,signal)});teams=new Teams(store,runner,profile);
});
afterEach(async()=>{teams.stop();await runner.shutdown();store.close();rmSync(root,{recursive:true,force:true});});
describe('team workflow',()=>{
 it('continues a quota-stopped chat with Codex and can return it to AGY',async()=>{
   working=async(c)=>{c.text('Parser partially fixed');return {status:'failed',error:'Weekly limit'};};
   const {id}=create(2,true);
   expect(()=>teams.handoff(id,'codex')).toThrow();
   await settle();
   reviews=[()=>{writeFileSync(join(cwd,'file.txt'),'fixed');return 'Finished parser';},()=> 'Tests passed'];
   const first=teams.handoff(id,'codex');
   expect(first.lead).toBe('codex');
   expect(store.getJob(first.active_job!)?.prompt).toContain('Parser partially fixed');
   expect(store.getSession(first.active_session!)).toMatchObject({agent:'codex',model:'codex-small',mode:'edits',cwd});
   expect((await settle()).status).toBe('ready');
   expect(()=>teams.handoff(id,'codex')).toThrow();
   expect(teams.chat(id).messages).toContainEqual(expect.objectContaining({role:'codex',text:'Finished parser'}));
   await teams.message(id,'Test it','Test it',[]);
   expect((await settle()).active_session).toBe(first.active_session);
   working=async(c)=>{c.text('Back');return {status:'completed'};};
   expect(teams.handoff(id,'antigravity').lead).toBe('antigravity');
   expect((await settle()).status).toBe('ready');
 });
 it('runs AGY then independent Codex review',async()=>{const r=create();expect((await settle()).status).toBe('completed');expect(teams.members(r.id).map((s)=>[s.agent,s.model,s.role])).toEqual([['antigravity','antigravity-small','working'],['codex','codex-small','reviewing']]);});
 it('verifies a repair even if Codex falsely says PASS',async()=>{reviews=[()=>{writeFileSync(join(cwd,'new.txt'),'fixed');return 'TEAM_REVIEW: PASS';},()=> 'Verified\nTEAM_REVIEW: PASS'];const r=create();expect((await settle()).status).toBe('completed');expect(teams.members(r.id).map((s)=>s.role)).toEqual(['working','reviewing','fixing']);});
 it('retries an internal error once and keeps status questions local after failure',async()=>{
   failures=2;
   working=async c=>{c.text('TEAM_TURN: WORK');return {status:'completed'};};
   reviews=[()=> 'Fix parser\nTEAM_REVIEW: HANDOFF'];
   const r=create(2,true);
   expect((await settle()).status).toBe('needs_attention');
   const worker=teams.members(r.id).find(s=>s.agent==='kiro')!;
   expect(store.jobsForSession(worker.id)).toHaveLength(2);
   await teams.message(r.id,'update?','update?',[]);
   expect(teams.get(r.id).status).toBe('needs_attention');
   expect(teams.chat(r.id).messages.at(-1)?.text).toContain('Internal error');
   teams.resume(r.id);
   expect((await settle()).status).toBe('completed');
   expect(store.jobsForSession(worker.id)).toHaveLength(2);
 });
 it('tracks the replacement Kiro job under AGY',async()=>{
   failures=1;
   working=async c=>{await new Promise<void>(resolve=>c.signal.addEventListener('abort',()=>resolve(),{once:true}));return {status:'cancelled'};};
   const r=create(2,false,'amazon-ergo');
   const d=new Delegations(store,()=>runner,profile as unknown as ModelCatalog,{baseUrl:'http://localhost',nodePath:process.execPath,scriptPath:'unused',teams});
   await d.start(r.active_job!,{agent:'kiro',prompt:'work',wait_seconds:0});
   const worker=teams.members(r.id).find(s=>s.agent==='kiro')!;
   await waitFor(()=>store.jobsForSession(worker.id)[0]?.status==='failed');
   await teams.tick();
   expect((await d.status(worker.id,1,r.active_job!)).status).toBe('completed');
   expect(store.getSession(worker.id)?.model).toBe('gpt-5.6-sol');
   teams.cancel(r.id);
 });
 it('switches Ergo to Kiro GPT-5.6 before Codex recovery and independent review',async()=>{
   failures=2;
   reviews=[()=> 'Fix parser\nTEAM_REVIEW: HANDOFF',()=> 'Finished partial edits',()=> 'TEAM_REVIEW: PASS'];
   const r=create(2,false,'amazon-ergo');
   expect((await settle()).status).toBe('completed');
   const worker=teams.members(r.id).find(s=>s.agent==='kiro')!;
   expect(worker.model).toBe('gpt-5.6-sol');
   expect(store.jobsForSession(worker.id)).toHaveLength(2);
   expect(teams.members(r.id).filter(s=>s.agent==='codex')).toHaveLength(3);
 });
 it('verifies successful retries with the other worker results',async()=>{
   failures=1;
   reviews=[()=> 'TEAM_TASK: a | fix a\nTEAM_TASK: b | fix b\nTEAM_REVIEW: HANDOFF'];
   const r=create();
   expect((await settle()).status).toBe('completed');
   expect(teams.members(r.id).filter(s=>s.agent==='kiro').map(s=>store.jobsForSession(s.id).length).sort()).toEqual([1,2]);
 });
 it('carries earlier findings across repair and verification rounds',async()=>{
   reviews=[()=> 'TEAM_TASK: worker.js | redirects\nTEAM_REVIEW: HANDOFF',()=> 'TEAM_TASK: worker.js | retries\nTEAM_REVIEW: HANDOFF',()=> 'TEAM_REVIEW: PASS'];
   const r=create(3);
   expect((await settle()).status).toBe('completed');
   for(const agent of ['kiro','codex']){
     const member=teams.members(r.id).filter(s=>s.agent===agent).at(-1)!;
     const prompt=store.jobsForSession(member.id)[0]!.prompt;
     expect(prompt).toContain('redirects');
     expect(prompt).toContain('retries');
   }
 });
 it('fans out repairs and verifies without restarting AGY',async()=>{
   reviews=[()=> 'TEAM_TASK: parser.ts | fix parser\nTEAM_TASK: ui.ts | fix display\nTEAM_REVIEW: HANDOFF',()=> 'TEAM_REVIEW: PASS'];
   const r=create();
   expect((await settle()).status).toBe('completed');
   expect(teams.members(r.id).map(s=>s.agent).sort()).toEqual(['antigravity','codex','codex','kiro','kiro']);
 });
 it('keeps overlapping repair assignments together',async()=>{
   reviews=[()=> 'TEAM_TASK: parser.ts | fix parser\nTEAM_TASK: ./parser.ts | fix types\nTEAM_REVIEW: HANDOFF'];
   const r=create();
   expect((await settle()).status).toBe('completed');
   expect(teams.members(r.id).filter(s=>s.agent==='kiro')).toHaveLength(1);
 });
 it('routes findings to Kiro and stops at pass limit',async()=>{reviews=[()=> 'Reproduce X\nTEAM_REVIEW: HANDOFF',()=> 'Still broken\nTEAM_REVIEW: HANDOFF'];const r=create();const result=await settle();expect(result.status).toBe('needs_attention');expect(result.pass).toBe(2);const work=teams.members(r.id).filter((s)=>s.role==='kiro');expect(work).toHaveLength(1);expect(store.jobsForSession(work[0]!.id)[0]!.prompt).toContain('Reproduce X');});
 it('never silently passes missing verdicts',async()=>{reviews=[()=> 'Looks fine'];create();expect((await settle()).status).toBe('needs_attention');});
 it('does not review failed implementation',async()=>{working=async()=>({status:'failed',error:'Build failed'});const r=create();expect((await settle()).status).toBe('needs_attention');expect(teams.members(r.id)).toHaveLength(1);});
 it('cancels and requires explicit resume',async()=>{working=async(c)=>{await new Promise<void>((r)=>c.signal.addEventListener('abort',()=>r(),{once:true}));return {status:'cancelled'};};const r=create();await waitFor(()=>store.getJob(teams.get(r.id).active_job!)?.status==='running');teams.cancel(r.id);await waitFor(()=>!store.jobsByStatus('running','queued').length);await teams.tick();expect(teams.get(r.id).status).toBe('cancelled');working=async(c)=>{c.text('Resumed');return {status:'completed'};};teams.resume(r.id);expect((await settle()).status).toBe('completed');});
 it('recovers interruption without automatically restarting work',async()=>{working=async()=>({status:'cancelled'});const r=create();await waitFor(()=>store.getJob(teams.get(r.id).active_job!)?.status==='cancelled');store.setJob(teams.get(r.id).active_job!,{status:'interrupted',error:'Restarted'});const restored=new Teams(store,runner,profile);await restored.tick();expect(restored.get(r.id).status).toBe('interrupted');expect(restored.members(r.id)).toHaveLength(1);});
 it('pins worker models and blocks other delegation targets',async()=>{
 working=async(c)=>{await new Promise<void>((r)=>c.signal.addEventListener('abort',()=>r(),{once:true}));return {status:'cancelled'};};const r=create(),job=teams.get(r.id).active_job!;
 const d=new Delegations(store,()=>runner,profile as unknown as ModelCatalog,{baseUrl:'http://localhost',nodePath:process.execPath,scriptPath:'unused',teams});
 await expect(d.start(job,{agent:'codex',prompt:'review',wait_seconds:0})).rejects.toThrow('only to Kiro');await expect(d.start(job,{agent:'kiro',model:'kiro-large',prompt:'work',wait_seconds:0})).rejects.toThrow('selected');
 holdWorker=true;
 for(let i=0;i<5;i++) await d.start(job,{agent:'kiro',prompt:'work '+i,wait_seconds:0});
 await expect(d.start(job,{agent:'kiro',prompt:'overflow',wait_seconds:0})).rejects.toThrow('concurrency limit');
 expect(teams.members(r.id).find((s)=>s.role==='kiro')!.model).toBe('kiro-small');teams.cancel(r.id);
 });
 it('reports when AGY is waiting for another session in the same checkout',async()=>{
  teams.stop();await runner.shutdown();
  const hold=async(c:TurnContext)=>{await new Promise<void>((r)=>c.signal.addEventListener('abort',()=>r(),{once:true}));return {status:'cancelled' as const};};
  const adapter=(id:Adapter['id']):Adapter=>({id,name:id,run:async(c)=>id==='codex'?hold(c):working(c)});
  runner=new JobRunner(store,{antigravity:adapter('antigravity'),kiro:adapter('kiro'),cursor:adapter('cursor'),codex:adapter('codex')},{maxJobs:2,agentPath:process.env.PATH!,emulatorLock:join(root,'lock'),assertCwd:(x)=>x,canStart:(s,running)=>teams.canStart(s,running,2),actionAllowed:(s,k,command)=>teams.actionAllowed(s,k,command),waitForAction:(s,k,command,signal)=>teams.waitForAction(s,k,command,signal)});
  teams=new Teams(store,runner,profile);
  const outsider=store.createSession({project:'alpha',title:'other',agent:'codex',model:'x',mode:'edits',cwd,worktree_branch:null,base_branch:null});
  runner.enqueue(outsider,'hold',false);
  await waitFor(()=>store.jobsForSession(outsider.id)[0]?.status==='running');
  const r=create(2,true);await teams.tick();
  expect(store.getJob(teams.get(r.id).active_job!)?.status).toBe('queued');
  expect(teams.get(r.id).detail).toBe('AGY is waiting for the Codex session in this checkout to finish');
  runner.cancel(store.jobsForSession(outsider.id)[0]!.id);
 });
 it('reserves a worker slot and blocks unrelated checkout writers',async()=>{
  working=async(c)=>{await new Promise<void>((r)=>c.signal.addEventListener('abort',()=>r(),{once:true}));return {status:'cancelled'};};
  const r=create();const coordinator=store.getSession(teams.get(r.id).active_session!)!;
  const outsider=store.createSession({project:'alpha',title:'other',agent:'codex',model:'x',mode:'edits',cwd,worktree_branch:null,base_branch:null});
  expect(teams.canStart(outsider,[],2)).toBe(false);
  const individual={...outsider,cwd:'/another'};
  expect(teams.canStart(coordinator,[individual],2)).toBe(true);
  expect(teams.canStart(individual,[coordinator,coordinator,coordinator,coordinator,coordinator,coordinator],6)).toBe(true);
  expect(teams.canStart(individual,Array(4).fill(individual),6)).toBe(false);
  expect(teams.canStart(coordinator,Array(4).fill(individual),6)).toBe(true);
  expect(teams.canStart(coordinator,Array(5).fill(coordinator),6)).toBe(false);
  const child=store.createSession({project:'alpha',title:'worker',agent:'kiro',model:'kiro-small',mode:'edits',cwd,worktree_branch:null,base_branch:null});teams.attach(r.id,child.id,'kiro');
  expect(teams.canStart(child,[coordinator],2)).toBe(true);expect(teams.canStart(child,Array(6).fill(coordinator),6)).toBe(false);teams.cancel(r.id);
 });
 it('isolates profiles and forwards only AWS auth to Bedrock',()=>{const p=teamProfiles('/bin',root,{CODING_TEAM_AWS_PROFILE:'team',CODING_TEAM_BEDROCK_REGION:'us-east-1',AWS_BEARER_TOKEN_BEDROCK:'test-token',OPENAI_API_KEY:'must-not-forward'});expect(p.runtime('codex').env).toEqual({AWS_PROFILE:'team',AWS_REGION:'us-east-1',AWS_BEARER_TOKEN_BEDROCK:'test-token'});expect(p.runtime('codex').args).toContain('model_provider="amazon-bedrock-runtime"');expect(p.runtime('antigravity').args).toContain(join(root,'team-gemini'));expect(p.runtime('kiro')).toEqual({});
  expect(sessionRuntime({id:'solo',agent:'codex'},undefined,p)).toEqual(p.runtime('codex'));
  expect(sessionRuntime({id:'solo',agent:'kiro'},undefined,p)).toBeUndefined();
  expect(sessionRuntime({id:'member',agent:'antigravity'},{forSession:()=>({id:'team'})},p)?.args).toContain(join(root,'team-gemini'));
 });
 it('defaults Kiro workers to the lowest advertised credit multiplier',async()=>{
  const catalog={...profile,get:async(a:Parameters<TeamProfiles['get']>[0])=>a==='kiro'?{available:true,models:[{id:'large',name:'Large (1.20x credits)'},{id:'small',name:'Small (0.05x credits)'}],defaultModel:'large',fetchedAt:Date.now()}:profile.get(a)};
  const team=new Teams(store,runner,catalog);
  expect((await team.available()).agents.find((a)=>a.id==='kiro')!.defaultModel).toBe('small');
 });
 it('keeps a conversational answer in AGY without starting review',async()=>{
  working=async(c)=>{c.text('What should we build?\nTEAM_TURN: CHAT');return {status:'completed'};};
  const r=create(2,true);expect((await settle()).status).toBe('ready');expect(teams.members(r.id)).toHaveLength(1);
  expect(teams.chat(r.id).messages.map((m)=>m.text).join(' ')).not.toContain('TEAM_TURN');
 });
 it('continues the same AGY session for follow-up chat messages',async()=>{
  const r=create(2,true);await settle();const sid=teams.get(r.id).active_session;
  await teams.message(r.id,'Use a blue header','Use a blue header',[]);await settle();
  expect(teams.get(r.id).active_session).toBe(sid);expect(teams.members(r.id)).toHaveLength(1);
  expect(teams.chat(r.id).messages.filter((m)=>m.role==='user').map((m)=>m.text)).toEqual(['Fix parser','Use a blue header']);
 });
 it('still reviews implementation changes made during a chat turn',async()=>{
  working=async(c)=>{writeFileSync(join(cwd,'new.txt'),'code');c.text('Built it.\nTEAM_TURN: WORK');return {status:'completed'};};
  const r=create(2,true);expect((await settle()).status).toBe('completed');expect(teams.members(r.id).some((s)=>s.agent==='codex')).toBe(true);
 });
 it('interrupts an active coordinator and follows the latest message',async()=>{
  working=async(c)=>{if(c.prompt.includes('Latest owner message')){c.text('Following your change\nTEAM_TURN: CHAT');return {status:'completed'};}await new Promise<void>((resolve)=>c.signal.addEventListener('abort',()=>resolve(),{once:true}));return {status:'cancelled'};};
  const r=create(2,true);await waitFor(()=>runner.isRunning(teams.get(r.id).active_job!));
  const result=await teams.message(r.id,'Latest owner message: change direction','change direction',[]);expect(result.steered).toBe('interrupted');
  expect((await settle()).status).toBe('ready');expect(teams.chat(r.id).messages.some((m)=>m.text.includes('Following your change'))).toBe(true);
 });
 it('adds steering and images to a running AGY turn when supported',async()=>{
  let receivedImages:unknown[]=[];
  working=async(c)=>new Promise<TurnResult>((resolve)=>{
    c.setSteer?.(async(text,images)=>{receivedImages=images;c.text('Using your latest reference\nTEAM_TURN: CHAT');resolve({status:'completed'});return true;});
  });
  const r=create(2,true);await waitFor(()=>runner.isRunning(teams.get(r.id).active_job!));
  const abs=join(cwd,'reference.png');writeFileSync(abs,'test');
  const result=await teams.message(r.id,'Use this','Use this',[{name:'reference.png',kind:'image',mime:'image/png',path:'reference.png',abs}]);
  expect(result.steered).toBe('added');expect(receivedImages).toEqual([{mime:'image/png',abs}]);
  expect((await settle()).status).toBe('ready');
 });
 it('allows AGY to pause for clarification without reviewing partial edits',async()=>{
  working=async(c)=>{writeFileSync(join(cwd,'partial.txt'),'partial');c.text('Which layout do you prefer?\nTEAM_TURN: CHAT');return {status:'completed'};};
  const r=create(2,true);expect((await settle()).status).toBe('ready');expect(teams.members(r.id)).toHaveLength(1);
 });
 it('stops an obsolete Kiro worker before following new steering',async()=>{
  holdWorker=true;
  working=async(c)=>{if(c.prompt.includes('Change direction')){c.text('Changed direction\nTEAM_TURN: CHAT');return {status:'completed'};}await new Promise<void>((resolve)=>c.signal.addEventListener('abort',()=>resolve(),{once:true}));return {status:'cancelled'};};
  const r=create(2,true),parent=teams.get(r.id).active_job!;
  const d=new Delegations(store,()=>runner,profile as unknown as ModelCatalog,{baseUrl:'http://localhost',nodePath:process.execPath,scriptPath:'unused',teams});
  await d.start(parent,{agent:'kiro',prompt:'Old instruction',wait_seconds:0});
  const child=teams.members(r.id).find((s)=>s.agent==='kiro')!,job=store.jobsForSession(child.id)[0]!;
  await teams.message(r.id,'Change direction','Change direction',[]);
  expect(store.getJob(job.id)!.status).toBe('cancelled');expect((await settle()).status).toBe('ready');
 });
 it('can steer AGY while Codex is reviewing',async()=>{
  working=async(c)=>{c.text(c.prompt.includes('Latest owner message:')?'Following the update\nTEAM_TURN: CHAT':'Finished implementation\nTEAM_TURN: WORK');return {status:'completed'};};
  reviews=[(c)=>new Promise<string>((resolve)=>c.signal.addEventListener('abort',()=>resolve('Review stopped'),{once:true}))];
  const r=create(2,true);await waitFor(()=>store.getJob(teams.get(r.id).active_job!)?.status==='completed');await teams.tick();
  const review=teams.get(r.id).active_job!;expect(teams.get(r.id).stage).toBe('reviewing');
  await teams.message(r.id,'Change the scope','Change the scope',[]);
  expect(store.getJob(review)!.status).toBe('cancelled');expect((await settle()).status).toBe('ready');
 });
 it('steering cancels an obsolete approval instead of leaving AGY blocked on it',async()=>{
  working=async(c)=>{if(c.prompt.includes('Skip that command')){c.text('Skipped it\nTEAM_TURN: CHAT');return {status:'completed'};}
    await c.authorize({kind:'execute',command:'echo old',paths:[cwd],title:'Old command',detail:'Old command'});return {status:'completed'};};
  const r=create(2,true);await waitFor(()=>store.pendingApprovals().length===1);const approval=store.pendingApprovals()[0]!;
  await teams.message(r.id,'Skip that command','Skip that command',[]);
  expect((await settle()).status).toBe('ready');expect(store.getApproval(approval.id)!.status).toBe('expired');
 });
 it('allows a read-only git status and waits for shared writes instead of rejecting the coordinator',async()=>{
  holdWorker=true;let attempt!:()=>void;let approved=false;
  working=async(c)=>{await new Promise<void>(resolve=>{attempt=resolve;});approved=await c.authorize({kind:'edit',command:null,paths:[join(cwd,'file.txt')],title:'Update shared file',detail:'Update shared file'});c.text('Ready\nTEAM_TURN: CHAT');return {status:'completed'};};
  const r=create(2,true),parent=teams.get(r.id).active_job!;const coordinator=store.getSession(teams.get(r.id).active_session!)!;
  const d=new Delegations(store,()=>runner,profile as unknown as ModelCatalog,{baseUrl:'http://localhost',nodePath:process.execPath,scriptPath:'unused',teams});
  await d.start(parent,{agent:'kiro',prompt:'Worker',wait_seconds:0});const worker=teams.members(r.id).find(s=>s.agent==='kiro')!,job=store.jobsForSession(worker.id)[0]!;
  expect(teams.actionAllowed(coordinator,'execute','git status')).toBe(true);expect(teams.actionAllowed(coordinator,'execute','git status; rm -rf x')).toBe(false);
  attempt();await waitFor(()=>store.eventsAfter(coordinator.id,0).some(e=>e.type==='tool'&&JSON.parse(e.data).status==='waiting'));
  expect(store.getJob(parent)!.status).toBe('running');runner.cancel(job.id);await waitFor(()=>store.getJob(parent)!.status==='completed');expect(approved).toBe(true);
  expect(store.eventsAfter(coordinator.id,0).some(e=>e.type==='tool'&&JSON.parse(e.data).status==='denied')).toBe(false);
 });
 it('requires a final standalone verdict marker',()=>{expect(reviewVerdict('TEAM_REVIEW: PASS')).toBe('pass');expect(reviewVerdict('quoted TEAM_REVIEW: PASS')).toBeNull();expect(reviewVerdict('TEAM_REVIEW: PASS\nUnresolved')).toBeNull();});
});

it('updates the current coordinator and changes models for the next job without losing history',async()=>{
  const r=create(2,true);
  await settle();
  await teams.configure(r.id,{mode:'ask',max_passes:4,agy_model:'antigravity-large'},'owner');
  expect(store.getSession(r.active_session!)?.mode).toBe('ask');
  await teams.message(r.id,'Continue','Continue',[]);
  expect((await settle()).max_passes).toBe(4);
  expect(teams.members(r.id).map(s=>s.model)).toEqual(['antigravity-large']);
  expect(teams.chat(r.id).messages.filter(m=>m.role==='user')).toHaveLength(2);
});
it('publishes review-only findings once, without an implementation loop',async()=>{
  const r=create(2,true);
  await settle();
  reviews=[()=> 'Check the parser.\nTEAM_REVIEW: HANDOFF'];
  teams.review(r.id);
  expect((await settle()).status).toBe('ready');
  expect(teams.members(r.id)).toHaveLength(2);
  const replies=teams.chat(r.id).messages.filter(m=>m.role==='codex');
  expect(replies).toHaveLength(1);
  expect(replies[0]!.text).toContain('Check the parser.');
  expect(replies[0]!.text).not.toContain('TEAM_REVIEW');
});
it('routes explicit AGY review requests without requiring changed files',async()=>{
  working=async c=>{c.text('TEAM_TURN: REVIEW');return {status:'completed'};};
  const r=create(2,true);
  expect((await settle()).status).toBe('ready');
  expect(teams.chat(r.id).messages.at(-1)?.role).toBe('codex');
});
it('accepts a focused Codex tool request from chat AGY and runs a single reviewer',async()=>{
  const d=new Delegations(store,()=>runner,profile as unknown as ModelCatalog,{baseUrl:'http://localhost',nodePath:process.execPath,scriptPath:'unused',teams});
  let release!:()=>void;
  const hold=new Promise<void>(resolve=>{release=resolve;});
  working=async c=>{await hold;c.text('Review requested.\nTEAM_TURN: CHAT');return {status:'completed'};};
  let focus='';
  reviews=[c=>{focus=c.prompt;return 'Checked.\nTEAM_REVIEW: PASS';}];
  const r=create(2,true);
  await waitFor(()=>store.getJob(r.active_job!)?.status==='running');
  expect((await d.start(r.active_job!,{agent:'codex',prompt:'Check parser boundaries'})).status).toBe('scheduled');
  release();
  await settle();
  expect(focus).toContain('Check parser boundaries');
  expect(teams.members(r.id).filter(s=>s.agent==='codex')).toHaveLength(1);
});

it('answers update? locally without disturbing a pending approval or the owner task',async()=>{
 working=async c=>{await c.authorize({kind:'execute',command:'echo test',paths:[cwd],title:'Run tests',detail:'Run tests'});return {status:'completed'};};
 const r=create(2,true);
 await waitFor(()=>store.pendingApprovals().length===1);
 const result=await teams.message(r.id,'update?','update?',[]);
 expect(result.steered).toBeNull();
 expect(teams.get(r.id)).toMatchObject({prompt:r.prompt,active_job:r.active_job,pass:1});
 expect(store.pendingApprovals()).toHaveLength(1);
 expect(teams.chat(r.id).messages.at(-1)?.text).toContain('Waiting for approval');
 expect(teams.statusQuestion(r.id,'update the dashboard')).toBeNull();
 teams.cancel(r.id);
});

it('routes a team task only to the chosen Cursor model and can switch back to Kiro between turns',async()=>{
  working=async c=>{await new Promise<void>(resolve=>c.signal.addEventListener('abort',()=>resolve(),{once:true}));return {status:'cancelled'};};
  const r=teams.create({project:'alpha',title:'Test',prompt:'Fix parser',cwd,branch:null,base:null,mode:'edits',agy_model:'antigravity-small',kiro_model:'',executor:'cursor',cursor_model:'cursor-large',codex_model:'codex-small',max_passes:2},{chat:true});
  const d=new Delegations(store,()=>runner,profile as unknown as ModelCatalog,{baseUrl:'http://localhost',nodePath:process.execPath,scriptPath:'unused',teams});
  await waitFor(()=>store.getJob(r.active_job!)?.status==='running');
  await expect(teams.configure(r.id,{executor:'kiro',kiro_model:'kiro-small'},'owner')).rejects.toThrow('current turn');
  await expect(d.start(r.active_job!,{agent:'kiro',prompt:'work'})).rejects.toThrow('only to Cursor');
  await d.start(r.active_job!,{agent:'cursor',prompt:'work',wait_seconds:0});
  expect(teams.members(r.id).find(s=>s.role==='cursor')).toMatchObject({agent:'cursor',model:'cursor-large',cwd});
  teams.cancel(r.id);
  await waitFor(()=>!store.jobsByStatus('running','queued').length);
  expect(await teams.configure(r.id,{executor:'kiro',kiro_model:'kiro-small'},'owner')).toMatchObject({executor:'kiro',kiro_model:'kiro-small'});
});
