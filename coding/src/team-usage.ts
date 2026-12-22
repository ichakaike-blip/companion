import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TeamProfiles } from './team-profile.js';
import { parseKiro, readCursorUsage, usageCommand, type AgentUsage, type UsageMeter } from './usage.js';
import type { BedrockUsage } from './bedrock-usage.js';
import { HttpError } from './projects.js';
import { childEnv } from './sanitize.js';

export function parseTeamQuota(quota:any,tier:any,email:string):Omit<AgentUsage,'checkedAt'> & {account:string} {
  if(!Array.isArray(quota?.buckets))return {agent:'antigravity',account:email,ok:false,meters:[],error:'AGY did not report quota buckets'};
  const grouped=new Map<string,{label:string;left:number;reset:string|null;models:number}>();
  for(const b of quota.buckets){
    if(typeof b.remainingFraction!=='number'||b.remainingFraction<0||b.remainingFraction>1)continue;
    const model=String(b.modelId??'');if(model.startsWith('tab_'))continue;
    const family=model.startsWith('gemini')?'Gemini models':model.startsWith('claude')?'Claude models':/gpt|openai/.test(model)?'GPT models':'Models';
    const window=b.tokenType==='WTUS'?'weekly':String(b.window??'quota');
    const reset=typeof b.resetTime==='string'?b.resetTime:null;
    const key=JSON.stringify([family,window,b.remainingFraction,reset]);
    const old=grouped.get(key);if(old){old.models++;continue;}
    grouped.set(key,{label:`${family}, ${window}`,left:b.remainingFraction,reset,models:1});
  }
  const meters:UsageMeter[]=[...grouped.values()].map(g=>({label:g.label,usedPercent:Math.round((1-g.left)*1000)/10,resetsAt:g.reset,detail:`Shared allowance across ${g.models} model${g.models===1?'':'s'}`}));
  return {agent:'antigravity',account:email,ok:meters.length>0,plan:tier?.currentTier?.name??null,meters,note:`Team Google account${tier?.currentTier?.id?' · '+tier.currentTier.id:''}`};
}

export class TeamUsageReader {
  private cache:{at:number;value:AgentUsage[]}|null=null;
  private inflight:Promise<AgentUsage[]>|null=null;
  constructor(private options:{profiles:TeamProfiles;agentPath:string;scratchDir:string;cursorAuth?:string},readonly cost:BedrockUsage){}
  async get(fresh=false,teamId?:string){
    const quotas=await this.quotas(fresh);
    await this.cost.backfill();
    return {usage:quotas,gpt:this.cost.summary(teamId),checkedAt:new Date().toISOString()};
  }
  async assertAgyAvailable(){
    const quotas=await this.quotas(false);
    const agy=quotas.find(a=>a.agent==='antigravity');
    if(agy?.ok&&agy.note?.includes('free-tier')&&agy.meters.length&&agy.meters.every(m=>m.usedPercent!==null&&m.usedPercent>=100)){
      const resets=agy.meters.map(m=>m.resetsAt).filter(Boolean).sort();
      throw new HttpError(429,`The Team AGY account has used its weekly quota${resets[0]?'; resets '+resets[0]:''}. Kiro work can continue independently.`);
    }
  }
  private quotas(fresh:boolean):Promise<AgentUsage[]>{
    if(!fresh&&this.cache&&Date.now()-this.cache.at<120000)return Promise.resolve(this.cache.value);
    return this.inflight??=this.read().then(value=>(this.cache={at:Date.now(),value},value)).finally(()=>{this.inflight=null;});
  }
  private async read():Promise<AgentUsage[]>{
    const safe=async(agent:AgentUsage['agent'],fn:()=>Promise<Omit<AgentUsage,'checkedAt'>>):Promise<AgentUsage>=>{
      try{return {...await fn(),checkedAt:new Date().toISOString()};}
      catch(e){return{agent,ok:false,meters:[],error:String((e as Error).message).slice(0,200),checkedAt:new Date().toISOString()};}
    };
    return Promise.all([
      safe('kiro',async()=>parseKiro(await usageCommand('kiro-cli',['chat','--no-interactive','/usage'],this.options.scratchDir,childEnv(this.options.agentPath)))),
      safe('antigravity',async()=>{
        // Refresh through the supported ACP profile, then read quota without model inference.
        const profile=await this.options.profiles.get('antigravity');
        if(!profile.available)throw new Error(profile.reason??'Team AGY is not signed in');
        const auth=JSON.parse(readFileSync(join(this.options.profiles.description.agyDataDir,'antigravity-oauth-token'),'utf8'));
        const token=auth.token?.access_token;if(typeof token!=='string')throw new Error('Team AGY token is unavailable');
        const request=async(method:string)=>{
          const response=await fetch(`https://daily-cloudcode-pa.googleapis.com/v1internal:${method}`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','User-Agent':'antigravity'},body:'{}',signal:AbortSignal.timeout(15000)});
          if(!response.ok)throw new Error(`Team AGY quota query returned HTTP ${response.status}`);
          return response.json();
        };
        const [quota,tier]=await Promise.all([request('retrieveUserQuota'),request('loadCodeAssist')]);
        return parseTeamQuota(quota,tier,String(auth.id_token_email??'Team AGY'));
      }),
      safe('cursor',async()=>readCursorUsage(this.options.cursorAuth)),
    ]);
  }
}
