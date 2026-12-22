import { join, isAbsolute } from 'node:path';
import { mkdirSync } from 'node:fs';
import { RpcPeer } from './agents/rpc.js';
import { ModelCatalog, MODEL_ID, type AgentModels } from './agents/models.js';
import type { AgentId } from './db.js';
import type { TurnContext } from './agents/types.js';
import { redact } from './sanitize.js';

export type Runtime = NonNullable<TurnContext['runtime']>;
export interface TeamProfiles {
  runtime(agent: AgentId): Runtime;
  get(agent: AgentId): Promise<AgentModels>;
  description: { agyDataDir: string; agyGeminiDir: string; bedrockRegion: string; bedrockProfile: string | null; bedrockProvider?: string };
}

/** Bedrock for every Codex session. Team AGY keeps its isolated profile; other individual agents keep their own accounts. */
export function sessionRuntime(session: { id: string; agent: AgentId }, teams: { forSession(id: string): unknown } | undefined, profiles: TeamProfiles): Runtime | undefined {
  if (session.agent === 'codex') return profiles.runtime('codex');
  return teams?.forSession(session.id) ? profiles.runtime(session.agent) : undefined;
}

/** Separate AGY OAuth/settings and explicit Bedrock provider, never a ChatGPT fallback. */
export function teamProfiles(path: string, stateDir: string, env: NodeJS.ProcessEnv = process.env): TeamProfiles {
  const agyDirName = env.CODING_TEAM_AGY_DIR_NAME ?? 'antigravity-cli';
  if (!/^[A-Za-z0-9_-]+$/.test(agyDirName)) throw new Error('Team AGY directory name must be a simple relative directory name');
  const agyGeminiDir = env.CODING_TEAM_AGY_GEMINI_DIR ?? join(stateDir, 'team-gemini');
  const agyDataDir = join(agyGeminiDir, agyDirName);
  for (const dir of [agyDataDir, agyGeminiDir]) {
    if (!isAbsolute(dir)) throw new Error('Team AGY directories must be absolute');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const region = env.CODING_TEAM_BEDROCK_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? 'us-west-2';
  const provider = env.CODING_TEAM_BEDROCK_PROVIDER ?? 'amazon-bedrock-runtime';
  if (!['amazon-bedrock-runtime', 'amazon-bedrock'].includes(provider)) throw new Error('Unsupported Team Bedrock provider');
  const profile = env.CODING_TEAM_AWS_PROFILE ?? env.AWS_PROFILE;
  const aws: NodeJS.ProcessEnv = {};
  for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN']) if (env[key]) aws[key] = env[key];
  aws.AWS_REGION = region;
  if (profile) aws.AWS_PROFILE = profile;
  const codex: Runtime = {
    provider,
    args: ['-c', `model_provider=${JSON.stringify(provider)}`, '-c', `model_providers.${provider}.aws.region=${JSON.stringify(region)}`, '-c', `model_providers.${provider}.aws.wire_api="responses"`, ...(profile ? ['-c', `model_providers.${provider}.aws.profile=${JSON.stringify(profile)}`] : [])],
    env: aws,
  };
  if (provider === 'amazon-bedrock-runtime') codex.args!.push('-c', 'web_search="disabled"');
  const agy: Runtime = { args: ['--app-data-dir', agyDirName, '--gemini-dir', agyGeminiDir] };
  const catalog = new ModelCatalog(path, 10 * 60_000, codex);
  let cached: AgentModels | undefined;
  let inflight: Promise<AgentModels> | undefined;
  const agyModels = async (): Promise<AgentModels> => {
    const at = Date.now();
    const peer = new RpcPeer('agy', ['acp', ...agy.args!], { cwd: stateDir, path });
    const timer = setTimeout(() => void peer.kill(), 25_000);
    try {
      await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'companion-team', version: '0.1.0' } });
      const r = await peer.request('session/new', { cwd: stateDir, mcpServers: [] });
      const models = (r.models?.availableModels ?? []).filter((m: any) => MODEL_ID.test(String(m.modelId))).map((m: any) => ({ id: String(m.modelId), name: String(m.name ?? m.modelId) }));
      if (!models.length) throw new Error('No models returned. Sign the team AGY profile into the other Google account.');
      return { available: true, models, defaultModel: String(r.models?.currentModelId ?? models[0].id), fetchedAt: at };
    } catch (e) {
      return { available: false, models: [], defaultModel: '', reason: redact(String((e as Error).message)).slice(0, 500), fetchedAt: at };
    } finally {
      clearTimeout(timer);
      await peer.kill(1000);
    }
  };
  return {
    description: { agyDataDir, agyGeminiDir, bedrockRegion: region, bedrockProfile: profile ?? null, bedrockProvider: provider },
    runtime: (agent) => agent === 'antigravity' ? agy : agent === 'codex' ? codex : {},
    get: async (agent) => {
      if (agent !== 'antigravity') return catalog.get(agent);
      if (cached && Date.now() - cached.fetchedAt < 60_000) return cached;
      return inflight ??= agyModels().then((r) => (cached = r)).finally(() => { inflight = undefined; });
    },
  };
}
