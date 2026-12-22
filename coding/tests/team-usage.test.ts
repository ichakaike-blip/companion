import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/db.js';
import {BedrockUsage,counts,estimateUsd,priceAstraHistory} from '../src/bedrock-usage.js';
import {parseTeamQuota,TeamUsageReader} from '../src/team-usage.js';
import type {TeamProfiles} from '../src/team-profile.js';
vi.mock('../src/usage.js',async()=>{const real=await vi.importActual<any>('../src/usage.js');return{...real,usageCommand:vi.fn(async()=> 'Estimated Usage | resets on 2027-01-01 | KIRO POWER\nCredits (3919.59 of 10000 covered in plan), 39.2%\nOverages: Disabled')};});
let store:Store,meter:BedrockUsage,root:string,sid:string,jid:string;
const tokens={input:1000,cached:400,write:300,output:100};
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'companion-usage-'));store=new Store(':memory:');store.db.exec('CREATE TABLE team_members(session_id TEXT PRIMARY KEY,team_id TEXT)');
 const s=store.createSession({project:'test',agent:'codex',model:'global.openai.gpt-6.2-sol',title:'Review',mode:'edits',cwd:root,worktree_branch:null,base_branch:null});sid=s.id;jid=store.createJob(sid,'Review',false).id;store.setJob(jid,{started_at:new Date().toISOString(),status:'completed'});store.db.prepare('INSERT INTO team_members VALUES(?,?)').run(sid,'team1');meter=new BedrockUsage(store,root);
});
afterEach(()=>{meter.close();store.close();rmSync(root,{recursive:true,force:true});vi.unstubAllGlobals();});
describe('Bedrock USD accounting',()=>{
 it('prices uncached input, cache reads, cache writes and output without double-counting reasoning',()=>{
  expect(estimateUsd('global.openai.gpt-6.2-sol',tokens,1000)!.usd).toBeCloseTo(.00239,10);
  expect(estimateUsd('us.openai.gpt-6.2-sol',tokens,1000)!.usd).toBeCloseTo(.002629,10);
  expect(estimateUsd('global.openai.gpt-6.2-sol',tokens,300000)!.usd).toBeCloseTo(.00428,10);
  expect(counts({inputTokens:1000,cachedInputTokens:400,cacheWriteInputTokens:300,outputTokens:100,reasoningOutputTokens:80})).toEqual(tokens);
  expect(estimateUsd('global.openai.gpt-6.1-terra',tokens,1000)!.usd).toBeCloseTo(.001195);
  expect(estimateUsd('global.openai.gpt-5.6-luna',tokens,1000)!.usd).toBeCloseTo(.000263);
  expect(estimateUsd('global.openai.gpt-5.6-luna',tokens,1000)!.source).toContain('gpt-56-luna.html');
  expect(estimateUsd('unknown-model',tokens,1000)).toBeNull();expect(counts({inputTokens:10,cachedInputTokens:20})).toBeNull();
 });
 it('deduplicates repeated cumulative notifications and records only increments',()=>{
  const ts=new Date().toISOString();meter.record(sid,jid,'thread','global.openai.gpt-6.2-sol','amazon-bedrock-runtime',tokens,tokens,ts,true);
  meter.record(sid,jid,'thread','global.openai.gpt-6.2-sol','amazon-bedrock-runtime',tokens,tokens,ts,true);
  expect((meter.summary().all as any).samples).toBe(1);expect((meter.summary().all as any).usd).toBeCloseTo(.00239);
  meter.record(sid,jid,'thread','global.openai.gpt-6.2-sol','amazon-bedrock-runtime',{input:2000,cached:800,write:600,output:200},tokens,ts,true);
  expect((meter.summary('team1').conversation as any).usd).toBeCloseTo(.00478);expect((meter.summary().all as any).input).toBe(2000);
 });
 it('prices an individual Codex session on the same Bedrock account without attaching it to a team conversation',()=>{
  store.db.prepare('DELETE FROM team_members').run();
  meter.record(sid,jid,'solo','global.openai.gpt-6.2-sol','amazon-bedrock-runtime',tokens,tokens,new Date().toISOString(),true);
  expect((meter.summary().all as any).samples).toBe(1);
  expect(meter.summary('team1').conversation).toMatchObject({samples:0});
  expect(meter.summary(undefined,sid).conversation).toMatchObject({samples:1,usd:expect.closeTo(.00239,8)});
 });
 it('does not price ChatGPT subscription usage or invent rates for unknown models',()=>{
  const ts=new Date().toISOString();meter.record(sid,jid,'plus','global.openai.gpt-6.2-sol','openai',tokens,tokens,ts,true);expect((meter.summary().all as any).samples).toBe(0);
  meter.record(sid,jid,'unknown','openai.future','amazon-bedrock-runtime',tokens,tokens,ts,true);expect((meter.summary().all as any).unpriced).toBe(1);
 });
 it('recovers prior Team Bedrock history and stays idempotent on rescans',async()=>{
  const dir=join(root,'sessions');mkdirSync(dir);const path=join(dir,'rollout.jsonl');const ts=new Date().toISOString();store.updateSession(sid,{agent_session_id:'historic'});
  const db=new DatabaseSync(join(root,'state_5.sqlite'));db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,model_provider TEXT)');db.prepare('INSERT INTO threads VALUES(?,?,?)').run('historic',path,'amazon-bedrock-runtime');db.close();
  const info={total_token_usage:{input_tokens:1000,cached_input_tokens:400,cache_write_input_tokens:300,output_tokens:100},last_token_usage:{input_tokens:1000,cached_input_tokens:400,cache_write_input_tokens:300,output_tokens:100}};
  writeFileSync(path,[{type:'event_msg',timestamp:ts,payload:{type:'token_count',info}},{type:'event_msg',timestamp:ts,payload:{type:'token_count',info}}].map(x=>JSON.stringify(x)).join('\n'));
  await meter.backfill();await meter.backfill();expect((meter.summary().all as any).usd).toBeCloseTo(.00239);expect(meter.summary().unreportedJobs).toBe(0);
 });
 it('collects live app-server token usage only for Team membership',()=>{
  store.addEvent(sid,jid,'usage',{provider:'amazon-bedrock-runtime',model:'global.openai.gpt-6.2-sol',threadId:'live',total:{inputTokens:1000,cachedInputTokens:400,cacheWriteInputTokens:300,outputTokens:100},last:{inputTokens:1000,cachedInputTokens:400,cacheWriteInputTokens:300,outputTokens:100},fromStart:true});
  expect((meter.summary().all as any).usd).toBeCloseTo(.00239);
 });
});
describe('Team quota accounts',()=>{
 it('groups shared Gemini quota without adding duplicated model percentages',()=>{
  const v=parseTeamQuota({buckets:[{modelId:'gemini-a',tokenType:'WTUS',remainingFraction:.013,resetTime:'2026-12-16T17:11:43Z'},{modelId:'gemini-b',tokenType:'WTUS',remainingFraction:.013,resetTime:'2026-12-16T17:11:43Z'},{modelId:'tab_flash',remainingFraction:1}]},{currentTier:{name:'Antigravity',id:'free-tier'}},'team@example.com');
  expect(v.account).toBe('team@example.com');expect(v.meters).toHaveLength(1);expect(v.meters[0]!.usedPercent).toBe(98.7);
 });
 it('uses the isolated Team token, never the default AGY CLI account, and blocks known exhausted free quota',async()=>{
  const path=join(root,'agy');mkdirSync(path);writeFileSync(join(path,'antigravity-oauth-token'),JSON.stringify({token:{access_token:'fixture-team-token'},id_token_email:'team@example.com'}));
  const get=vi.fn(async()=>({available:true,models:[],defaultModel:'',fetchedAt:Date.now()}));
  const profiles={get,description:{agyDataDir:path}} as unknown as TeamProfiles;
  const cursorAuth=join(root,'cursor-auth.json');writeFileSync(cursorAuth,JSON.stringify({accessToken:'fixture-cursor-token'}));
  const fetcher=vi.fn(async(url:string,options:any)=>{
    if(String(url).includes('DashboardService')){
      expect(options.headers.Authorization).toBe('Bearer fixture-cursor-token');
      return new Response(JSON.stringify(String(url).endsWith('GetPlanInfo')?{planInfo:{planName:'Plus'}}:{billingCycleEnd:'1798227622735',planUsage:{totalPercentUsed:14.23,autoPercentUsed:14.23},displayMessage:"You've used 14% of your included usage"}));
    }
    expect(options.headers.Authorization).toBe('Bearer fixture-team-token');expect(options.headers['User-Agent']).toBe('antigravity');return new Response(JSON.stringify(url.endsWith('loadCodeAssist')?{currentTier:{name:'Antigravity',id:'free-tier'}}:{buckets:[{modelId:'gemini-a',tokenType:'WTUS',remainingFraction:0,resetTime:'2026-12-16T17:11:43Z'}]}));
  });vi.stubGlobal('fetch',fetcher);
  const reader=new TeamUsageReader({profiles,agentPath:'/bin',scratchDir:root,cursorAuth},meter);
  const data=await reader.get();expect((data.usage.find(a=>a.agent==='antigravity') as any).account).toBe('team@example.com');expect(data.usage.find(a=>a.agent==='kiro')!.meters[0]!.usedPercent).toBe(39.2);
  expect(data.usage.find(a=>a.agent==='cursor')).toMatchObject({ok:true,plan:'Plus'});expect(data.usage.find(a=>a.agent==='cursor')!.meters[0]).toMatchObject({label:'Included usage',usedPercent:14.2});
  expect(JSON.stringify(data)).not.toContain('fixture-team-token');expect(JSON.stringify(data)).not.toContain('fixture-cursor-token');await expect(reader.assertAgyAvailable()).rejects.toThrow('used its weekly quota');
  await reader.get();expect(fetcher).toHaveBeenCalledTimes(4);
 });
});

it('uses published Astra 6.3 Standard rates and prices existing requests exactly once',()=>{
 const id='global.openai.gpt-6.3-astra';
 const request={input:30000,cached:10000,write:10000,output:10000};
 expect(estimateUsd(id,request,272000)!.usd).toBeCloseTo(.584,9);
 expect(estimateUsd(id,request,272001)!.usd).toBeCloseTo(.968,9);
 expect(estimateUsd('us.openai.gpt-6.3-astra',request,272000)!.usd).toBeCloseTo(.6424,9);
 expect(estimateUsd(id,request,272000)!.source).toContain('model-card-openai-gpt-6-3-astra.html');
 meter.record(sid,jid,'astra',id,'amazon-bedrock-runtime',request,request,new Date().toISOString(),true);
 store.db.exec('UPDATE team_bedrock_samples SET usd=NULL,source=NULL');
 expect(priceAstraHistory(store.db)).toBe(1);
 expect(priceAstraHistory(store.db)).toBe(0);
 expect(meter.summary('team1').conversation).toMatchObject({samples:1,unpriced:0,usd:.584});
});
