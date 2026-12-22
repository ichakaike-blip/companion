import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
/**
 * Plan usage for the signed-in agents, read without running a model:
 * Kiro `/usage`, Cursor DashboardService period usage, and Codex Bedrock spend notes.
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
  agent: 'kiro' | 'antigravity' | 'codex' | 'cursor';
  ok: boolean;
  plan?: string | null;
  meters: UsageMeter[];
  note?: string | null;
  error?: string;
  checkedAt: string;
}
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export function usageCommand(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, ms = 30_000): Promise<string> {
  return new Promise((res, rej) => {
    execFile(cmd, args, { cwd, env, timeout: ms, maxBuffer: 2 * 1024 * 1024 }, (e, out, err) => (e && !out ? rej(new Error(String(err || e.message).split('\n')[0])) : res(String(out).replace(ANSI, ''))));
  });
}
/** "Credits (3774.40 of 10000 covered in plan), 37.7%" plus "resets on 2026-12-01 | KIRO POWER". */
export function parseKiro(text: string): Omit<AgentUsage, 'checkedAt'> {
  const c = /Credits\s*\(([\d.,]+)\s+of\s+([\d.,]+)[^)]*\)\s*,?\s*([\d.]+)%/i.exec(text);
  const reset = /resets on\s+(\d{4}-\d{2}-\d{2})/i.exec(text);
  const plan = /\|\s*resets on[^|]*\|\s*([A-Z][A-Z0-9 +]+)/.exec(text);
  const over = /Overages:\s*(\w+)/i.exec(text);
  if (!c) return { agent: 'kiro', ok: false, meters: [], error: 'could not read the usage output' };
  const used = Number(c[1]!.replace(/,/g, ''));
  const total = Number(c[2]!.replace(/,/g, ''));
  return {
    agent: 'kiro',
    ok: true,
    plan: plan?.[1]?.trim() ?? null,
    meters: [{ label: 'Credits this month', usedPercent: Number(c[3]), detail: `${used.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} credits`, resetsAt: reset ? `${reset[1]}T00:00:00Z` : null }],
    note: over ? `Overages: ${over[1]!.toLowerCase()}` : null,
  };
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
export function parseCodex(r: any): Omit<AgentUsage, 'checkedAt'> {
  const rl = r?.rateLimits;
  if (!rl) return { agent: 'codex', ok: false, meters: [], error: 'no rate limits in the answer' };
  const win = (w: any, label: string): UsageMeter | null =>
    w && typeof w.usedPercent === 'number'
      ? { label: `${label} (${w.windowDurationMins >= 1440 ? `${Math.round(w.windowDurationMins / 1440)}-day` : `${Math.round(w.windowDurationMins / 60)}-hour`})`, usedPercent: w.usedPercent, resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null }
      : null;
  const meters = [win(rl.primary, 'Short window'), win(rl.secondary, 'Weekly window')].filter(Boolean) as UsageMeter[];
  const credits = rl.credits?.unlimited ? 'unlimited credits' : rl.credits?.hasCredits ? `credits balance ${rl.credits.balance}` : null;
  const blocked = rl.rateLimitReachedType || r?.ordinaryUsageAllowed === false ? (r?.rateLimitUpsell?.title ?? 'Limit reached') : null;
  return { agent: 'codex', ok: true, plan: rl.planType ?? null, meters, note: [blocked, credits].filter(Boolean).join(' · ') || null };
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
  constructor(private opts: { agentPath: string; scratchDir: string; cursorAuth?: string }) {}
  get(fresh = false): Promise<AgentUsage[]> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 120_000) return Promise.resolve(this.cache.value);
    return (this.inflight ??= this.read()
      .then((v) => ((this.cache = { at: Date.now(), value: v }), v))
      .finally(() => (this.inflight = null)));
  }
  private async read(): Promise<AgentUsage[]> {
    const env = { ...process.env, PATH: this.opts.agentPath, NO_COLOR: '1', TERM: 'dumb' };
    const at = () => new Date().toISOString();
    const safe = async (agent: AgentUsage['agent'], f: () => Promise<Omit<AgentUsage, 'checkedAt'>>): Promise<AgentUsage> => {
      try {
        return { ...(await f()), checkedAt: at() };
      } catch (e) {
        return { agent, ok: false, meters: [], error: String((e as Error).message).slice(0, 200), checkedAt: at() };
      }
    };
    return Promise.all([
      safe('kiro', async () => parseKiro(await usageCommand('kiro-cli', ['chat', '--no-interactive', '/usage'], this.opts.scratchDir, env))),
      safe('cursor', async () => readCursorUsage(cursorAuthFile(this.opts.cursorAuth))),
      safe('codex', async () => ({ agent: 'codex' as const, ok: true, plan: 'Amazon Bedrock', meters: [], note: 'Dollar estimates use the same Amazon Bedrock rates as Team.' })),
    ]);
  }
}
