import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcPeer } from './rpc.js';
import { run } from '../projects.js';
import { childEnv } from '../sanitize.js';
import type { ModelInfo } from './types.js';

export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

export const CURSOR_MODEL_ID = /^[A-Za-z0-9][\w.:-]{0,79}(?:\[[\w.-]+=[\w.-]+(?:,[\w.-]+=[\w.-]+)*\])?$/;

/** `kiro-cli chat --list-models`: "* auto   1.00x credits   description" rows. */
export function parseKiroModels(out: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*\*?\s*([a-z0-9][a-z0-9._-]+)\s{2,}([\d.]+x credits)\s{2,}(.*)$/i.exec(line);
    if (m) models.push({ id: m[1]!, name: `${m[1]} (${m[2]})` });
  }
  return models;
}

/** `agy models`: "id<TAB>Display name" rows after a "Fetching…" banner. */
export function parseAgyModels(out: string): ModelInfo[] {
  return out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((p) => p.length >= 2 && MODEL_ID.test(p[0]!.trim()))
    .map((p) => ({ id: p[0]!.trim(), name: p[1]!.trim() }));
}

async function cursorModels(path: string): Promise<AgentModels> {
  const cwd = await mkdtemp(join(tmpdir(), 'companion-cursor-'));
  const peer = new RpcPeer('cursor-agent', ['acp','--trust'], {cwd,path});
  const timer = setTimeout(() => void peer.kill(), 15000);
  try {
    await peer.request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'companion',version:'1'}});
    const s:any = await peer.request('session/new',{cwd,mcpServers:[]});
    const config = s.configOptions?.find((c:any)=>c.category==='model'||c.id==='model');
    const raw = s.models?.availableModels ?? config?.options ?? [];
    const models:ModelInfo[] = [];
    for (const option of raw.flatMap((o:any)=>o.options ?? [o])) {
      const id = option.modelId ?? option.value;
      if(typeof id==='string' && id.length <= 256 && CURSOR_MODEL_ID.test(id) && !models.some(m=>m.id===id))
        models.push({id,name:String(option.name ?? id).replace(/^composer-/, "Composer ").replace(/^grok-/, "Grok ")});
    }
    if(!models.length) throw new Error('Cursor returned no models');
    const current = s.models?.currentModelId ?? config?.currentValue;
    return {available:true,models,defaultModel:models.find(m=>m.id===current)?.id ?? models[0]!.id,fetchedAt:Date.now()};
  } catch (error) {
    const reason = /auth|login/i.test(String(error)) ? 'Sign in with cursor-agent login on the VM' : 'Could not load Cursor models. Check cursor-agent status.';
    return {available:false,models:[],defaultModel:'',reason,fetchedAt:Date.now()};
  } finally {
    clearTimeout(timer);
    await peer.kill(500);
    await rm(cwd,{recursive:true,force:true});
  }
}

async function codexModels(path: string, runtime: { args?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<{ models: ModelInfo[]; def: string | null }> {
  const peer = new RpcPeer('codex', [...(runtime.args ?? []), 'app-server'], { cwd: process.env.HOME ?? '/', path, jsonrpcField: false, env: runtime.env });
  const timer = setTimeout(() => void peer.kill(), 20_000);
  try {
    await peer.request('initialize', { clientInfo: { name: 'companion_coding', title: 'Companion Coding', version: '0.1.0' }, capabilities: null });
    peer.notifyPeer('initialized');
    const r: any = await peer.request('model/list', {});
    const data: any[] = Array.isArray(r?.data) ? r.data : [];
    const models = data.filter((m) => !m.hidden && MODEL_ID.test(String(m.id))).map((m) => ({ id: String(m.id), name: String(m.displayName ?? m.id) }));
    return { models, def: data.find((m) => m.isDefault)?.id ?? null };
  } finally {
    clearTimeout(timer);
    await peer.kill(1000);
  }
}

export interface AgentModels {
  available: boolean;
  models: ModelInfo[];
  defaultModel: string;
  reason?: string;
  fetchedAt: number;
}

export const KIRO_DEFAULT = 'claude-opus-5.5';

/** Asks each authenticated CLI for its real model list. Cached; failures are reported, never invented. */
export class ModelCatalog {
  private cache = new Map<string, AgentModels>();
  private inflight = new Map<string, Promise<AgentModels>>();
  constructor(
    private path: string,
    private ttlMs = 10 * 60_000,
    private runtime: { args?: string[]; env?: NodeJS.ProcessEnv } = {},
  ) {}

  async get(agent: 'codex' | 'kiro' | 'antigravity' | 'cursor'): Promise<AgentModels> {
    const c = this.cache.get(agent);
    if (c && Date.now() - c.fetchedAt < (agent === 'cursor' && !c.available ? 5000 : this.ttlMs)) return c;
    let p = this.inflight.get(agent);
    if (!p) {
      p = this.fetch(agent)
        .then((r) => {
          // Keep the last good list if a refresh fails transiently.
          if (!r.available && c?.available) return { ...c, fetchedAt: Date.now() - this.ttlMs + 60_000 };
          this.cache.set(agent, r);
          return r;
        })
        .finally(() => this.inflight.delete(agent));
      this.inflight.set(agent, p);
    }
    return c && c.available ? c : p; // serve stale while refreshing
  }

  private async fetch(agent: 'codex' | 'kiro' | 'antigravity' | 'cursor'): Promise<AgentModels> {
    const env = childEnv(this.path);
    const at = Date.now();
    try {
      if (agent === 'cursor') return await cursorModels(this.path);
      if (agent === 'kiro') {
        const r = await run('kiro-cli', ['chat', '--list-models'], { env, timeoutMs: 30_000 });
        const models = parseKiroModels(r.stdout);
        if (!models.length) return { available: false, models: [], defaultModel: KIRO_DEFAULT, reason: 'kiro-cli returned no models (is it logged in?)', fetchedAt: at };
        const def = models.some((m) => m.id === KIRO_DEFAULT) ? KIRO_DEFAULT : models[0]!.id;
        return { available: true, models, defaultModel: def, fetchedAt: at };
      }
      if (agent === 'antigravity') {
        const r = await run('agy', ['models'], { env, timeoutMs: 30_000 });
        const models = parseAgyModels(r.stdout);
        if (!models.length) return { available: false, models: [], defaultModel: '', reason: 'agy returned no models (is it logged in?)', fetchedAt: at };
        return { available: true, models, defaultModel: models[0]!.id, fetchedAt: at };
      }
      const { models, def } = await codexModels(this.path, this.runtime);
      if (!models.length) return { available: false, models: [], defaultModel: '', reason: this.runtime.args?.length ? 'codex returned no Bedrock models' : 'codex returned no models (is it logged in?)', fetchedAt: at };
      return { available: true, models, defaultModel: def ?? models[0]!.id, fetchedAt: at };
    } catch (e) {
      return { available: false, models: [], defaultModel: agent === 'kiro' ? KIRO_DEFAULT : '', reason: `could not list models: ${(e as Error).message.slice(0, 200)}`, fetchedAt: at };
    }
  }
}
