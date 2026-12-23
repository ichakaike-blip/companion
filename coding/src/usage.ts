import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TeamProfiles } from './team-profile.js';

/**
 * Plan usage for the signed-in agents, read without running a model:
 * Antigravity (shared AGY Google account) quota and Cursor DashboardService period usage.
 * Cached for two minutes; `fresh` forces a re-read.
 */
export interface UsageMeter {
  label: string;
  /** 0..100, share used. */
  usedPercent: number | null;
  detail?: string;
  resetsAt?: string | null;
}
export interface AgentUsage {
  agent: 'antigravity' | 'cursor';
  account?: string;
  ok: boolean;
  plan?: string | null;
  meters: UsageMeter[];
  note?: string | null;
  error?: string;
  checkedAt: string;
}

export function parseAgy(json: string): Omit<AgentUsage, 'checkedAt'> {
  const d = JSON.parse(json)?.command?.data;
  if (!d || !Array.isArray(d.groups)) return { agent: 'antigravity', ok: false, meters: [], error: 'no usage data in the answer' };
  const meters: UsageMeter[] = [];
  for (const g of d.groups) {
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      const left = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null;
      const window = b.window === 'weekly' ? 'weekly' : /5h|five/i.test(`${b.id} ${b.name}`) ? '5-hour' : String(b.window ?? '');
      const reset = typeof b.reset_time === 'string' && !b.reset_time.startsWith('1970') ? b.reset_time : null;
      meters.push({ label: `${g.name}, ${window}`, usedPercent: left === null ? null : Math.round((1 - left) * 1000) / 10, detail: b.description ?? undefined, resetsAt: reset });
    }
  }
  return { agent: 'antigravity', ok: true, meters, plan: null };
}

export function parseAgyQuota(quota: any, tier: any, email: string): Omit<AgentUsage, 'checkedAt'> & { account: string } {
  if (!Array.isArray(quota?.buckets)) return { agent: 'antigravity', account: email, ok: false, meters: [], error: 'AGY did not report quota buckets' };
  const grouped = new Map<string, { label: string; left: number; reset: string | null; models: number }>();
  for (const b of quota.buckets) {
    if (typeof b.remainingFraction !== 'number' || b.remainingFraction < 0 || b.remainingFraction > 1) continue;
    const model = String(b.modelId ?? '');
    if (model.startsWith('tab_')) continue;
    const family = model.startsWith('gemini') ? 'Gemini models' : model.startsWith('claude') ? 'Claude models' : /gpt|openai/.test(model) ? 'GPT models' : 'Models';
    const window = b.tokenType === 'WTUS' ? 'weekly' : String(b.window ?? 'quota');
    const reset = typeof b.resetTime === 'string' ? b.resetTime : null;
    const key = JSON.stringify([family, window, b.remainingFraction, reset]);
    const old = grouped.get(key);
    if (old) {
      old.models++;
      continue;
    }
    grouped.set(key, { label: `${family}, ${window}`, left: b.remainingFraction, reset, models: 1 });
  }
  const meters: UsageMeter[] = [...grouped.values()].map((g) => ({
    label: g.label,
    usedPercent: Math.round((1 - g.left) * 1000) / 10,
    resetsAt: g.reset,
    detail: `Shared allowance across ${g.models} model${g.models === 1 ? '' : 's'}`,
  }));
  return {
    agent: 'antigravity',
    account: email,
    ok: meters.length > 0,
    plan: tier?.currentTier?.name ?? null,
    meters,
    note: `Google account${tier?.currentTier?.id ? ' · ' + tier.currentTier.id : ''}`,
  };
}

export async function readAgyUsage(profiles: TeamProfiles): Promise<Omit<AgentUsage, 'checkedAt'> & { account: string }> {
  // Refresh through the supported ACP profile, then read quota without model inference.
  const profile = await profiles.get('antigravity');
  if (!profile.available) throw new Error(profile.reason ?? 'AGY is not signed in');
  const auth = JSON.parse(readFileSync(join(profiles.description.agyDataDir, 'antigravity-oauth-token'), 'utf8'));
  const token = auth.token?.access_token;
  if (typeof token !== 'string') throw new Error('AGY token is unavailable');
  const request = async (method: string) => {
    const response = await fetch(`https://daily-cloudcode-pa.googleapis.com/v1internal:${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'antigravity' },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`AGY quota query returned HTTP ${response.status}`);
    return response.json();
  };
  const [quota, tier] = await Promise.all([request('retrieveUserQuota'), request('loadCodeAssist')]);
  return parseAgyQuota(quota, tier, String(auth.id_token_email ?? 'AGY'));
}

function epochMs(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function usedPercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}
export function cursorAuthFile(path = process.env.CURSOR_AUTH_FILE): string {
  return path || join(homedir(), '.config/cursor/auth.json');
}
/** Cursor Plus/Pro included usage from GetCurrentPeriodUsage, plus the plan name when GetPlanInfo succeeds. */
export function parseCursor(period: any, plan?: any): Omit<AgentUsage, 'checkedAt'> {
  const usage = period?.planUsage;
  const total = usedPercent(usage?.totalPercentUsed);
  if (total === null) return { agent: 'cursor', ok: false, meters: [], error: 'no usage data in the answer' };
  const resetMs = epochMs(period?.billingCycleEnd) || epochMs(plan?.planInfo?.includedUsageResetsAt) || epochMs(plan?.planInfo?.billingCycleEnd);
  const resetsAt = resetMs ? new Date(resetMs).toISOString() : null;
  const meters: UsageMeter[] = [{ label: 'Included usage', usedPercent: total, detail: typeof period?.displayMessage === 'string' ? period.displayMessage : undefined, resetsAt }];
  const auto = usedPercent(usage?.autoPercentUsed);
  const api = usedPercent(usage?.apiPercentUsed);
  if (auto !== null) meters.push({ label: 'Auto models', usedPercent: auto, resetsAt });
  if (api !== null) meters.push({ label: 'API models', usedPercent: api, resetsAt });
  const planName = typeof plan?.planInfo?.planName === 'string' ? plan.planInfo.planName : null;
  return { agent: 'cursor', ok: true, plan: planName, meters, note: typeof period?.displayMessage === 'string' ? period.displayMessage : null };
}
export async function readCursorUsage(authFile = cursorAuthFile()): Promise<Omit<AgentUsage, 'checkedAt'>> {
  let token = '';
  try {
    const auth = JSON.parse(readFileSync(authFile, 'utf8'));
    if (typeof auth?.accessToken === 'string') token = auth.accessToken;
  } catch {}
  if (!token) throw new Error('Cursor is not signed in');
  const post = async (method: string) => {
    const response = await fetch(`https://api2.cursor.sh/aiserver.v1.DashboardService/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) throw new Error('Cursor login expired; run cursor-agent login');
    if (!response.ok) throw new Error(`Cursor usage query returned HTTP ${response.status}`);
    return response.json();
  };
  const [period, plan] = await Promise.all([post('GetCurrentPeriodUsage'), post('GetPlanInfo').catch(() => null)]);
  return parseCursor(period, plan);
}

export class UsageReader {
  private cache: { at: number; value: AgentUsage[] } | null = null;
  private inflight: Promise<AgentUsage[]> | null = null;
  constructor(private opts: { profiles: TeamProfiles; cursorAuth?: string }) {}
  get(fresh = false): Promise<AgentUsage[]> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 120_000) return Promise.resolve(this.cache.value);
    return (this.inflight ??= this.read()
      .then((v) => ((this.cache = { at: Date.now(), value: v }), v))
      .finally(() => (this.inflight = null)));
  }
  private async read(): Promise<AgentUsage[]> {
    const at = () => new Date().toISOString();
    const safe = async (agent: AgentUsage['agent'], f: () => Promise<Omit<AgentUsage, 'checkedAt'>>): Promise<AgentUsage> => {
      try {
        return { ...(await f()), checkedAt: at() };
      } catch (e) {
        return { agent, ok: false, meters: [], error: String((e as Error).message).slice(0, 200), checkedAt: at() };
      }
    };
    return Promise.all([
      safe('antigravity', () => readAgyUsage(this.opts.profiles)),
      safe('cursor', () => readCursorUsage(cursorAuthFile(this.opts.cursorAuth))),
    ]);
  }
}
