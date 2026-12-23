import type { TeamProfiles } from './team-profile.js';
import { UsageReader, parseAgyQuota, type AgentUsage } from './usage.js';
import { HttpError } from './projects.js';

export const parseTeamQuota = parseAgyQuota;

export class TeamUsageReader {
  private reader: UsageReader;
  constructor(options: { profiles: TeamProfiles; cursorAuth?: string; usage?: UsageReader }) {
    this.reader = options.usage ?? new UsageReader({ profiles: options.profiles, cursorAuth: options.cursorAuth });
  }
  async get(fresh = false): Promise<{ usage: AgentUsage[]; checkedAt: string }> {
    const quotas = await this.reader.get(fresh);
    return { usage: quotas, checkedAt: new Date().toISOString() };
  }
  async assertAgyAvailable() {
    const quotas = await this.reader.get(false);
    const agy = quotas.find((a) => a.agent === 'antigravity');
    if (agy?.ok && agy.note?.includes('free-tier') && agy.meters.length && agy.meters.every((m) => m.usedPercent !== null && m.usedPercent >= 100)) {
      const resets = agy.meters.map((m) => m.resetsAt).filter(Boolean).sort();
      throw new HttpError(429, `The AGY account has used its weekly quota${resets[0] ? '; resets ' + resets[0] : ''}. Cursor work can continue independently.`);
    }
  }
}
