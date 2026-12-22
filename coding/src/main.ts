import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { Projects } from './projects.js';
import { JobRunner } from './jobs.js';
import { Terminal } from './terminal.js';
import { Results } from './results.js';
import { ModelCatalog } from './agents/models.js';
import { AcpAdapter } from './agents/acp.js';
import { CodexAdapter } from './agents/codex.js';
import { tailscaleIdentify, ownerLogin, isTailnetAddr } from './auth.js';
import { createApp, listen } from './server.js';
import type { Server } from 'node:http';
import { Delegations, delegateScript } from './delegate.js';
import { BedrockUsage } from './bedrock-usage.js';
import { TeamUsageReader } from './team-usage.js';
import { Teams, INDIVIDUAL_SLOTS } from './teams.js';
import { sessionRuntime, teamProfiles } from './team-profile.js';
import { UsageReader } from './usage.js';
import { NtfyNotifier, notifyConfigProblem } from './notify.js';

const cfg = loadConfig();
process.env.PATH = cfg.agentPath; // git, tailscale, flock and the agent CLIs resolve from here
const store = new Store(join(cfg.stateDir, 'coding.db'));
const projects = new Projects(cfg);
const profiles = teamProfiles(cfg.agentPath, cfg.stateDir);
const catalog = new ModelCatalog(cfg.agentPath, 10 * 60_000, profiles.runtime('codex'));
const adapters = {
  cursor: new AcpAdapter('cursor', 'Cursor', 'cursor-agent', ['acp','--trust']),
  kiro: new AcpAdapter('kiro', 'Kiro', 'kiro-cli', ['acp', '--agent-engine', 'v2']),
  antigravity: new AcpAdapter('antigravity', 'Antigravity', 'agy', ['acp'], true),
  codex: new CodexAdapter('codex'),
};
const assertCwd = (cwd: string) => projects.assertCwd(cwd);
// Remembered grants match only the verified node owner; until the lookup finishes, none match (they ask).
let ownerKnown: string | null = null;
// "Ask another agent" tool: a stdio MCP server per Kiro/Antigravity turn that calls back over loopback.
const distDir = dirname(fileURLToPath(import.meta.url));
let delegations: Delegations | null = null;
let teams: Teams | undefined;
const runner = new JobRunner(store, adapters, {
  beforeStart: async (s) => {if(s.agent==='antigravity'&&teams?.forSession(s.id))await teamUsage.assertAgyAvailable();},
  canStart: (s, running) => teams?.canStart(s, running, cfg.maxJobs) ?? true,
  runtimeFor: (s) => sessionRuntime(s, teams, profiles),
  actionAllowed: (s, kind, command) => teams?.actionAllowed(s, kind, command) ?? true,
  waitForAction: (s,kind,command,signal) => teams?.waitForAction(s,kind,command,signal) ?? Promise.resolve(true),
  maxJobs: cfg.maxJobs + INDIVIDUAL_SLOTS,
  agentPath: cfg.agentPath,
  emulatorLock: cfg.emulatorLock,
  assertCwd,
  owner: () => ownerKnown,
  mcpFor: (s, jobId) => delegations?.mcpFor(s, jobId) ?? [],
});
teams = new Teams(store, runner, profiles);
const bedrockUsage = new BedrockUsage(store);
const teamUsage = new TeamUsageReader({profiles,agentPath:cfg.agentPath,scratchDir:cfg.stateDir},bedrockUsage);
void bedrockUsage.backfill();
delegations = new Delegations(store, () => runner, catalog, { baseUrl: `http://127.0.0.1:${cfg.port}`, nodePath: process.execPath, scriptPath: delegateScript(distDir), teams });
const usage = new UsageReader({ agentPath: cfg.agentPath, scratchDir: cfg.stateDir });
const terminal = new Terminal(store, runner, cfg.stateDir, cfg.agentPath, assertCwd);
const results = new Results(store, cfg.reportsDir, () => store.listSessions(20).map((s) => ({ id: s.id, cwd: s.cwd, title: s.title, project: s.project })));

// Phone notifications (ntfy): approval requests with Approve/Deny buttons, and "run finished". Off until a topic is set.
if (cfg.ntfyTopic) {
  const problem = notifyConfigProblem({ url: cfg.ntfyUrl, topic: cfg.ntfyTopic, actionBase: cfg.notifyBase });
  if (problem) console.error(`notifications disabled: ${problem}`);
  else {
    new NtfyNotifier(store, { url: cfg.ntfyUrl, topic: cfg.ntfyTopic, token: cfg.ntfyToken || undefined, actionBase: cfg.notifyBase }).attach();
    console.log(`notifications on: ntfy at ${new URL(cfg.ntfyUrl).host}, buttons call ${new URL(cfg.notifyBase).host}`);
  }
}

let owner: Promise<string> | null = null;
const getOwner = () => (owner ??= ownerLogin(cfg.ownerLogin).catch((e) => ((owner = null), Promise.reject(e))));

const tailnetHosts: string[] = [];
let tailnetAddr: { host: string; port: number } | null = null;
if (cfg.tailnetListen) {
  const m = /^(\d+\.\d+\.\d+\.\d+):(\d+)$/.exec(cfg.tailnetListen);
  if (!m || !isTailnetAddr(m[1]!)) throw new Error(`CODING_TAILNET_LISTEN must be <tailscale-ip>:<port>, got ${cfg.tailnetListen}`);
  tailnetAddr = { host: m[1]!, port: Number(m[2]) };
  tailnetHosts.push(`${m[1]}:${m[2]}`, ...cfg.tailnetNames.map((n) => `${n}:${m[2]}`));
}

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const app = createApp({ cfg, store, projects, runner, terminal, results, catalog, identify: tailscaleIdentify, owner: () => getOwner().then((o) => (ownerKnown = o)), publicDir, tailnetHosts, delegations, usage, teams, teamUsage });

runner.reconcile();
teams.start();
const servers: Server[] = [await listen(app, 'loopback', cfg.host, cfg.port)];
console.log(`companion-coding listening on http://${cfg.host}:${cfg.port} (loopback, for tailscale serve)`);
if (tailnetAddr) {
  servers.push(await listen(app, 'tailnet', tailnetAddr.host, tailnetAddr.port));
  console.log(`companion-coding tailnet listener on http://${tailnetAddr.host}:${tailnetAddr.port} (identity via tailscale whois)`);
}
// Warm the model lists so the first page load doesn't wait on three CLIs.
for (const a of ['kiro', 'codex', 'cursor'] as const) void catalog.get(a);
void getOwner().then(
  (o) => ((ownerKnown = o), console.log(`owner: ${o}`)),
  (e) => console.error(`owner lookup failed: ${e.message}`),
);

let stopping = false;
const stop = async (sig: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`${sig}: stopping; running jobs will be marked interrupted`);
  for (const s of servers) s.close();
  for (const s of servers) s.closeAllConnections();
  teams?.stop();
  bedrockUsage.close();
  await runner.shutdown();
  store.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
