import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTeamQuota, TeamUsageReader } from '../src/team-usage.js';
import { UsageReader } from '../src/usage.js';
import type { TeamProfiles } from '../src/team-profile.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-usage-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('AGY and Cursor quota accounts', () => {
  it('groups shared Gemini quota without adding duplicated model percentages', () => {
    const v = parseTeamQuota(
      {
        buckets: [
          { modelId: 'gemini-a', tokenType: 'WTUS', remainingFraction: 0.013, resetTime: '2026-12-16T17:11:43Z' },
          { modelId: 'gemini-b', tokenType: 'WTUS', remainingFraction: 0.013, resetTime: '2026-12-16T17:11:43Z' },
          { modelId: 'tab_flash', remainingFraction: 1 },
        ],
      },
      { currentTier: { name: 'Antigravity', id: 'free-tier' } },
      'team@example.com',
    );
    expect(v.account).toBe('team@example.com');
    expect(v.meters).toHaveLength(1);
    expect(v.meters[0]!.usedPercent).toBe(98.7);
  });

  it('uses the shared AGY token for both personal and Team usage and blocks known exhausted free quota', async () => {
    const path = join(root, 'agy');
    mkdirSync(path);
    writeFileSync(join(path, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'fixture-team-token' }, id_token_email: 'team@example.com' }));
    const get = vi.fn(async () => ({ available: true, models: [], defaultModel: '', fetchedAt: Date.now() }));
    const profiles = { get, description: { agyDataDir: path, agyGeminiDir: root } } as unknown as TeamProfiles;
    const cursorAuth = join(root, 'cursor-auth.json');
    writeFileSync(cursorAuth, JSON.stringify({ accessToken: 'fixture-cursor-token' }));
    const fetcher = vi.fn(async (url: string, options: any) => {
      if (String(url).includes('DashboardService')) {
        expect(options.headers.Authorization).toBe('Bearer fixture-cursor-token');
        return new Response(
          JSON.stringify(
            String(url).endsWith('GetPlanInfo')
              ? { planInfo: { planName: 'Plus' } }
              : { billingCycleEnd: '1798227622735', planUsage: { totalPercentUsed: 14.23, autoPercentUsed: 14.23 }, displayMessage: "You've used 14% of your included usage" },
          ),
        );
      }
      expect(options.headers.Authorization).toBe('Bearer fixture-team-token');
      expect(options.headers['User-Agent']).toBe('antigravity');
      return new Response(
        JSON.stringify(url.endsWith('loadCodeAssist') ? { currentTier: { name: 'Antigravity', id: 'free-tier' } } : { buckets: [{ modelId: 'gemini-a', tokenType: 'WTUS', remainingFraction: 0, resetTime: '2026-12-16T17:11:43Z' }] }),
      );
    });
    vi.stubGlobal('fetch', fetcher);
    const usage = new UsageReader({ profiles, cursorAuth });
    const reader = new TeamUsageReader({ profiles, cursorAuth, usage });
    const data = await reader.get();
    expect(data.usage.map((a) => a.agent)).toEqual(['antigravity', 'cursor']);
    expect(data.usage.find((a) => a.agent === 'antigravity')!.account).toBe('team@example.com');
    expect(data.usage.find((a) => a.agent === 'cursor')).toMatchObject({ ok: true, plan: 'Plus' });
    expect(data.usage.find((a) => a.agent === 'cursor')!.meters[0]).toMatchObject({ label: 'Included usage', usedPercent: 14.2 });
    expect(JSON.stringify(data)).not.toContain('fixture-team-token');
    expect(JSON.stringify(data)).not.toContain('fixture-cursor-token');
    await expect(reader.assertAgyAvailable()).rejects.toThrow('used its weekly quota');
    // Personal workspace reader shares the same cache.
    const personal = await usage.get();
    expect(personal.map((a) => a.agent)).toEqual(['antigravity', 'cursor']);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});
