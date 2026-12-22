import { DatabaseSync } from 'node:sqlite';
import { readdirSync, statSync, realpathSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Store } from './db.js';
import { isInside } from './projects.js';

export interface TokenCounts { input:number; cached:number; write:number; output:number; }
export function counts(value:any):TokenCounts|null {
  if(!value||typeof value!=='object')return null;
  const get=(camel:string,snake:string)=>value[camel]??value[snake]??0;
  const c={input:get('inputTokens','input_tokens'),cached:get('cachedInputTokens','cached_input_tokens'),write:get('cacheWriteInputTokens','cache_write_input_tokens'),output:get('outputTokens','output_tokens')};
  return Object.values(c).every(n=>Number.isSafeInteger(n)&&n>=0)&&c.cached+c.write<=c.input?c:null;
}
/** Published Standard commercial rates, verified 2026-12-09. Reasoning is included in output. */
export function estimateUsd(model:string,tokens:TokenCounts,requestInput:number):{usd:number;source:string}|null {
  const id=model.replace(/^(?:global|us)\./,'');
  const rates:Record<string,[number,number,number]>={
    // AWS Standard Global CRIS, verified 2026-12-12. Cache reads cost 5% of input.
    'openai.gpt-6.3-astra':[8,40,.05],
    'openai.gpt-6.2-sol':[2,10,.05], 'openai.gpt-6.2-astra':[8,40,.05],
    'openai.gpt-6.1-sol':[2,10,.05], 'openai.gpt-6-sol':[2,10,.1], 'openai.gpt-6-luna':[.1,.5,.1],
    'openai.gpt-6.1-terra':[1,5,.05], 'openai.gpt-6-astra':[10,50,.1],
    'openai.gpt-5.6-sol':[4,20,.1], 'openai.gpt-5.6-terra':[2,12,.1], 'openai.gpt-5.6-luna':[.2,1.2,.1],
  };
  const rate=rates[id];if(!rate)return null;
  const premium=model.startsWith('global.')?1:1.1;
  const long=requestInput>272000;
  const input=rate[0]*premium*(long?2:1),output=rate[1]*premium*(long?1.5:1);
  const uncached=tokens.input-tokens.cached-tokens.write;
  return {usd:(uncached*input+tokens.cached*input*rate[2]+tokens.write*input*1.25+tokens.output*output)/1e6,
    source:id==='openai.gpt-6.3-astra'?'https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html':
      `https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-${id.replace('openai.','').replace('5.6','56').replaceAll('.','-')}.html`};
}

// Historical samples hold the token delta for each request. Never change counters or insert duplicates.
export function priceAstraHistory(db:DatabaseSync) {
  const rows=db.prepare(`SELECT id,model,input,cached,write,output FROM team_bedrock_samples
    WHERE usd IS NULL AND model IN ('global.openai.gpt-6.3-astra','us.openai.gpt-6.3-astra','openai.gpt-6.3-astra')
    AND provider IN ('amazon-bedrock','amazon-bedrock-runtime') AND input>=cached+write`).all() as unknown as (TokenCounts & {id:number;model:string})[];
  if(!rows.length)return 0;
  const update=db.prepare('UPDATE team_bedrock_samples SET usd=?,source=? WHERE id=? AND usd IS NULL');
  db.exec('BEGIN IMMEDIATE');
  let changed=0;
  try {
    for(const row of rows){
      const price=estimateUsd(row.model,row,row.input);
      if(price)changed+=Number(update.run(price.usd,price.source,row.id).changes);
    }
    db.exec('COMMIT');
    return changed;
  } catch(error){db.exec('ROLLBACK');throw error;}
}

export class BedrockUsage {
  private seen=new Map<string,string>();
  private scanning:Promise<void>|null=null;
  private off:()=>void;
  constructor(private store:Store,private codexHome=join(homedir(),'.codex')){
    store.db.exec(`CREATE TABLE IF NOT EXISTS team_bedrock_counters(thread_id TEXT PRIMARY KEY,input INTEGER NOT NULL,cached INTEGER NOT NULL,write INTEGER NOT NULL,output INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS team_bedrock_samples(id INTEGER PRIMARY KEY AUTOINCREMENT,team_id TEXT NOT NULL,session_id TEXT NOT NULL,job_id TEXT NOT NULL,thread_id TEXT NOT NULL,model TEXT NOT NULL,provider TEXT NOT NULL,ts TEXT NOT NULL,input INTEGER NOT NULL,cached INTEGER NOT NULL,write INTEGER NOT NULL,output INTEGER NOT NULL,usd REAL,source TEXT,partial INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS team_bedrock_scope ON team_bedrock_samples(team_id,ts);`);
    priceAstraHistory(store.db);
    this.off=store.onEvent(e=>{if(e.type!=='usage')return;const data=JSON.parse(e.data);const total=counts(data.total),last=counts(data.last);if(total&&last)this.record(e.session_id,e.job_id!,data.threadId,data.model,data.provider,total,last,e.ts,Boolean(data.fromStart));});
  }
  close(){this.off();}
  record(session:string,job:string,thread:string,model:string,provider:string,total:TokenCounts,last:TokenCounts,ts:string,fromStart=false){
    if(!['amazon-bedrock','amazon-bedrock-runtime'].includes(provider)||!thread||!job)return;
    const membership=this.store.db.prepare('SELECT team_id FROM team_members WHERE session_id=?').get(session) as {team_id:string}|undefined;
    const teamId=membership?.team_id ?? 'individual';
    const prior=this.store.db.prepare('SELECT input,cached,write,output FROM team_bedrock_counters WHERE thread_id=?').get(thread) as unknown as TokenCounts|undefined;
    if(prior&&Object.keys(total).some(k=>total[k as keyof TokenCounts]<prior[k as keyof TokenCounts]))return;
    const delta=prior?{input:total.input-prior.input,cached:total.cached-prior.cached,write:total.write-prior.write,output:total.output-prior.output}:fromStart?total:last;
    if(Object.values(delta).every(n=>n===0))return;
    const price=delta.input>=delta.cached+delta.write?estimateUsd(model,delta,last.input):null;
    this.store.db.exec('BEGIN IMMEDIATE');
    try{
      this.store.db.prepare('INSERT INTO team_bedrock_samples(team_id,session_id,job_id,thread_id,model,provider,ts,input,cached,write,output,usd,source,partial) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(teamId,session,job,thread,model,provider,ts,delta.input,delta.cached,delta.write,delta.output,price?.usd??null,price?.source??null,!prior&&!fromStart?1:0);
      this.store.db.prepare('INSERT INTO team_bedrock_counters VALUES(?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET input=excluded.input,cached=excluded.cached,write=excluded.write,output=excluded.output').run(thread,total.input,total.cached,total.write,total.output);
      this.store.db.exec('COMMIT');
    }catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
  /** Recover Team Bedrock threads. Individual Codex now uses the same provider; ChatGPT threads stay unpriced. */
  backfill():Promise<void>{return this.scanning??=this.scan().finally(()=>{this.scanning=null;});}
  private async scan(){
    let db:DatabaseSync|undefined;
    try{
      const file=readdirSync(this.codexHome).filter(n=>/^state_\d+\.sqlite$/.test(n)).sort((a,b)=>Number(b.match(/\d+/)![0])-Number(a.match(/\d+/)![0]))[0];
      if(!file)return;db=new DatabaseSync(join(this.codexHome,file),{readOnly:true});
      const sessions=this.store.db.prepare("SELECT s.id,s.model,s.agent_session_id FROM sessions s JOIN team_members m ON m.session_id=s.id WHERE s.agent='codex' AND s.agent_session_id IS NOT NULL").all() as Array<{id:string;model:string;agent_session_id:string}>;
      for(const s of sessions){
        const row=db.prepare('SELECT rollout_path,model_provider FROM threads WHERE id=?').get(s.agent_session_id) as {rollout_path:string;model_provider:string}|undefined;
        if(!row||!['amazon-bedrock','amazon-bedrock-runtime'].includes(row.model_provider))continue;
        try{
          const path=realpathSync(row.rollout_path);if(!isInside(join(this.codexHome,'sessions'),path))continue;
          const st=statSync(path),signature=`${st.size}:${st.mtimeMs}`;if(this.seen.get(path)===signature)continue;
          const jobs=this.store.jobsForSession(s.id);
          const lines=createInterface({input:createReadStream(path),crlfDelay:Infinity});
          for await(const line of lines){
            let event:any;try{event=JSON.parse(line);}catch{continue;}
            if(event.type!=='event_msg'||event.payload?.type!=='token_count')continue;
            const info=event.payload.info,total=counts(info?.total_token_usage),last=counts(info?.last_token_usage);
            const ts=event.timestamp;if(!total||!last||typeof ts!=='string')continue;
            const job=jobs.filter(j=>j.created_at<=ts).at(-1)??jobs[0];if(!job)continue;
            this.record(s.id,job.id,s.agent_session_id,s.model,row.model_provider,total,last,ts,true);
          }
          this.seen.set(path,signature);
        }catch{/* A thread being rotated or written will be retried on the next refresh. */}
      }
    }catch{/* Missing thread history is reported as incomplete coverage, never an invented bill. */}finally{db?.close();}
  }
  summary(teamId?:string, sessionId?:string){
    const now=new Date(),month=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1)).toISOString(),today=now.toISOString().slice(0,10)+'T00:00:00.000Z';
    const aggregate=(since:string, scope?:{column:'team_id'|'session_id'; value:string})=>this.store.db.prepare(`SELECT COALESCE(SUM(usd),0) usd,COALESCE(SUM(input),0) input,COALESCE(SUM(cached),0) cached,COALESCE(SUM(write),0) cacheWrite,COALESCE(SUM(output),0) output,COUNT(*) samples,COUNT(DISTINCT job_id) jobs,COALESCE(SUM(CASE WHEN usd IS NULL THEN 1 ELSE 0 END),0) unpriced,COALESCE(SUM(partial),0) partial FROM team_bedrock_samples WHERE ts>=?${scope?` AND ${scope.column}=?`:''}`).get(...(scope?[since,scope.value]:[since]));
    const missing=this.store.db.prepare("SELECT COUNT(*) count FROM jobs j JOIN sessions s ON s.id=j.session_id JOIN team_members m ON m.session_id=s.id WHERE s.agent='codex' AND j.started_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM team_bedrock_samples u WHERE u.job_id=j.id)").get() as {count:number};
    const models=this.store.db.prepare('SELECT model,COALESCE(SUM(usd),0) usd,SUM(input) input,SUM(output) output,COUNT(*) samples FROM team_bedrock_samples GROUP BY model').all();
    const conversation=sessionId?aggregate('',{column:'session_id',value:sessionId}):teamId?aggregate('',{column:'team_id',value:teamId}):null;
    return {provider:'Amazon Bedrock',currency:'USD',estimated:true,today:aggregate(today),month:aggregate(month),all:aggregate(''),conversation,models,unreportedJobs:missing.count,pricingAsOf:'2026-12-12',note:'Team and individual Codex on Amazon Bedrock. Published Standard commercial rates; includes cache reads/writes and long-context pricing. Excludes taxes, discounts, and web-search/tool charges. This is an estimate, not the AWS invoice.'};
  }
}
