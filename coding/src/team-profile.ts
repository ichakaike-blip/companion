import { join, isAbsolute } from 'node:path';
import { mkdirSync } from 'node:fs';
import { ModelCatalog, type AgentModels } from './agents/models.js';
import type { AgentId } from './db.js';
import type { TurnContext } from './agents/types.js';

export type Runtime = NonNullable<TurnContext['runtime']>;

export interface TeamProfiles {
  catalog: ModelCatalog;
  runtime(agent: AgentId): Runtime;
  get(agent: AgentId): Promise<AgentModels>;
  description: { agyDataDir: string; agyGeminiDir: string };
}

/** Every Antigravity session (individual and Team) uses the shared AGY account. Cursor uses its CLI account. */
export function sessionRuntime(session: { id: string; agent: AgentId }, profiles: TeamProfiles): Runtime | undefined {
  return session.agent === 'antigravity' ? profiles.runtime('antigravity') : undefined;
}

/** Shared AGY OAuth/settings profile used by both personal and Team workspaces. */
export function teamProfiles(path: string, stateDir: string, env: NodeJS.ProcessEnv = process.env): TeamProfiles {
  const agyDirName = env.CODING_TEAM_AGY_DIR_NAME ?? 'antigravity-cli';
  if (!/^[A-Za-z0-9_-]+$/.test(agyDirName)) throw new Error('AGY directory name must be a simple relative directory name');
  const agyGeminiDir = env.CODING_TEAM_AGY_GEMINI_DIR ?? join(stateDir, 'team-gemini');
  const agyDataDir = join(agyGeminiDir, agyDirName);
  for (const dir of [agyDataDir, agyGeminiDir]) {
    if (!isAbsolute(dir)) throw new Error('AGY directories must be absolute');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const agy: Runtime = { args: ['--app-data-dir', agyDirName, '--gemini-dir', agyGeminiDir] };
  const catalog = new ModelCatalog(path, 10 * 60_000, { args: agy.args!, cwd: stateDir });
  return {
    catalog,
    description: { agyDataDir, agyGeminiDir },
    runtime: (agent) => (agent === 'antigravity' ? agy : {}),
    get: (agent) => catalog.get(agent),
  };
}
