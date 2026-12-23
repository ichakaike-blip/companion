import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcPeer } from './rpc.js';
import { redact } from '../sanitize.js';
import type { ModelInfo } from './types.js';

export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

export const CURSOR_MODEL_ID = /^[A-Za-z0-9][\w.:-]{0,79}(?:\[[\w.-]+=[\w.-]+(?:,[\w.-]+=[\w.-]+)*\])?$/;

/** `agy models`: "id<TAB>Display name" rows after a "Fetching…" banner. */
export function parseAgyModels(out: string): ModelInfo[] {
  return out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((p) => p.length >= 2 && MODEL_ID.test(p[0]!.trim()))
    .map((p) => ({ id: p[0]!.trim(), name: p[1]!.trim() }));
}

async function agyModels(path: string, runtime?: { args?: string[]; cwd?: string }): Promise<AgentModels> {
  const at = Date.now();
  const owned = !runtime?.cwd;
  const cwd = runtime?.cwd ?? (await mkdtemp(join(tmpdir(), 'companion-agy-')));
  const peer = new RpcPeer('agy', ['acp', ...(runtime?.args ?? [])], { cwd, path });
  const timer = setTimeout(() => void peer.kill(), 25_000);
  try {
    await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'companion', version: '0.1.0' } });
    const r = await peer.request('session/new', { cwd, mcpServers: [] });
    const models: ModelInfo[] = (r.models?.availableModels ?? [])
      .filter((m: any) => MODEL_ID.test(String(m.modelId)))
      .map((m: any) => ({ id: String(m.modelId), name: String(m.name ?? m.modelId) }));
    if (!models.length) throw new Error('No models returned. Sign the AGY profile into your Google account.');
    const current = String(r.models?.currentModelId ?? '');
    return { available: true, models, defaultModel: models.find((m) => m.id === current)?.id ?? models[0]!.id, fetchedAt: at };
  } catch (e) {
    return { available: false, models: [], defaultModel: '', reason: redact(String((e as Error).message)).slice(0, 500), fetchedAt: at };
  } finally {
    clearTimeout(timer);
    await peer.kill(1000);
    if (owned) await rm(cwd, { recursive: true, force: true });
  }
}

async function cursorModels(path: string): Promise<AgentModels> {
  const cwd = await mkdtemp(join(tmpdir(), 'companion-cursor-'));
  const peer = new RpcPeer('cursor-agent', ['acp', '--trust'], { cwd, path });
  const timer = setTimeout(() => void peer.kill(), 15_000);
  try {
    await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'companion', version: '1' } });
    const s: any = await peer.request('session/new', { cwd, mcpServers: [] });
    const config = s.configOptions?.find((c: any) => c.category === 'model' || c.id === 'model');
    const raw = s.models?.availableModels ?? config?.options ?? [];
    const models: ModelInfo[] = [];
    for (const option of raw.flatMap((o: any) => o.options ?? [o])) {
      const id = option.modelId ?? option.value;
      if (typeof id === 'string' && id.length <= 256 && CURSOR_MODEL_ID.test(id) && !models.some((m) => m.id === id))
        models.push({ id, name: String(option.name ?? id).replace(/^composer-/, 'Composer ').replace(/^grok-/, 'Grok ') });
    }
    if (!models.length) throw new Error('Cursor returned no models');
    const current = s.models?.currentModelId ?? config?.currentValue;
    return { available: true, models, defaultModel: models.find((m) => m.id === current)?.id ?? models[0]!.id, fetchedAt: Date.now() };
  } catch (error) {
    const reason = /auth|login/i.test(String(error)) ? 'Sign in with cursor-agent login on the VM' : 'Could not load Cursor models. Check cursor-agent status.';
    return { available: false, models: [], defaultModel: '', reason, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
    await peer.kill(500);
    await rm(cwd, { recursive: true, force: true });
  }
}

export interface AgentModels {
  available: boolean;
  models: ModelInfo[];
  defaultModel: string;
  reason?: string;
  fetchedAt: number;
}

/** Asks each authenticated CLI for its real model list. Cached; failures are reported, never invented. */
export class ModelCatalog {
  private cache = new Map<string, AgentModels>();
  private inflight = new Map<string, Promise<AgentModels>>();
  constructor(
    private path: string,
    private ttlMs = 10 * 60_000,
    private agyRuntime?: { args?: string[]; cwd?: string },
  ) {}

  async get(agent: 'antigravity' | 'cursor'): Promise<AgentModels> {
    const c = this.cache.get(agent);
    const ttl = !c?.available ? 5_000 : agent === 'antigravity' ? Math.min(this.ttlMs, 60_000) : this.ttlMs;
    if (c && Date.now() - c.fetchedAt < ttl) return c;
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

  private async fetch(agent: 'antigravity' | 'cursor'): Promise<AgentModels> {
    try {
      if (agent === 'cursor') return await cursorModels(this.path);
      return await agyModels(this.path, this.agyRuntime);
    } catch (e) {
      return { available: false, models: [], defaultModel: '', reason: `could not list models: ${(e as Error).message.slice(0, 200)}`, fetchedAt: Date.now() };
    }
  }
}
