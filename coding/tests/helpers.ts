import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import type { Server } from 'node:http';
import { loadConfig, type Config } from '../src/config.js';
import { Store } from '../src/db.js';
import { Projects } from '../src/projects.js';
import { JobRunner } from '../src/jobs.js';
import { Terminal } from '../src/terminal.js';
import { Results } from '../src/results.js';
import { AcpAdapter } from '../src/agents/acp.js';
import { CodexAdapter } from '../src/agents/codex.js';
import { createApp, listen } from '../src/server.js';
import type {TeamUsageReader} from '../src/team-usage.js';
import type { Identify } from '../src/auth.js';
import type { ModelCatalog } from '../src/agents/models.js';
import { Teams } from '../src/teams.js';
import type { TeamProfiles } from '../src/team-profile.js';
import { Delegations } from '../src/delegate.js';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const OWNER = 'owner@example.com';
export const HOST = 'coding.test';

function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-C', path, ...a], { stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'T');
  writeFileSync(join(path, 'README.md'), '# hi\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
}

/** Test identity: the X-Test-Login header stands in for the Tailscale identity (production uses auth.ts). */
export const testIdentify: Identify = async (req) => {
  const l = req.headers['x-test-login'];
  return typeof l === 'string' ? { login: l, via: 'serve' } : null;
};

export interface Harness {
  root: string;
  cfg: Config;
  store: Store;
  runner: JobRunner;
  teams?: Teams;
  server: Server;
  port: number;
  call: (method: string, path: string, opts?: { body?: unknown; headers?: Record<string, string>; login?: string | null; raw?: boolean }) => Promise<{ status: number; headers: Record<string, any>; body: any; text: string }>;
  cookie: string;
  csrf: string;
  bootstrap: () => Promise<void>;
  close: (keep?: boolean) => Promise<void>;
}

/** `root` reopens an earlier harness's state (a service restart); otherwise a fresh one is created. */
export async function makeHarness(opts: { teamUsage?: TeamUsageReader; teams?: boolean; maxJobs?: number; approvalTimeoutMs?: number; root?: string } = {}): Promise<Harness> {
  const fresh = !opts.root;
  const root = opts.root ?? mkdtempSync(join(tmpdir(), 'coding-test-'));
  const projectsRoot = join(root, 'projects');
  const reports = join(root, 'reports');
  if (fresh) {
  for (const n of ['alpha', 'beta', 'cloudflare', 'sporty']) gitRepo(join(projectsRoot, n));
  mkdirSync(join(projectsRoot, 'not-a-repo'));
  symlinkSync('/etc', join(projectsRoot, 'evil'));
  mkdirSync(join(reports, 'build-artifacts', 'screenshots'), { recursive: true });
  mkdirSync(join(reports, 'build-artifacts', 'raw-logs'), { recursive: true });
  writeFileSync(join(reports, 'kiro-companion-builds.txt'), 'M1 backend tests ..... PASS 97 tests\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n');
  writeFileSync(join(reports, 'kiro-companion-builds.exit'), '0\n');
  writeFileSync(join(reports, 'build-artifacts', 'screenshots', 'companion-launch.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(reports, 'build-artifacts', 'raw-logs', 'companion-logcat.png'), 'raw');
  writeFileSync(join(reports, 'build-artifacts', 'screenshots', '.env'), 'SECRET=1');
  writeFileSync(join(reports, 'build-artifacts', 'screenshots', 'keystore.png'), 'x');
  symlinkSync('/etc/hostname', join(reports, 'build-artifacts', 'screenshots', 'link.png'));
  }
  const stateDir = join(root, 'state');
  const cfg: Config = {
    ...loadConfig({ CODING_PORT: '0' } as NodeJS.ProcessEnv),
    projectsRoot,
    stateDir,
    reportsDir: reports,
    emulatorLock: join(root, 'emulator.lock'),
    publicHosts: [HOST],
    ownerLogin: OWNER,
    maxJobs: opts.maxJobs ?? 2,
    agentPath: process.env.PATH ?? '/usr/bin:/bin',
  };
  const store = new Store(join(stateDir, 'coding.db'));
  const projects = new Projects(cfg);
  const node = process.execPath;
  const adapters = {
    cursor: new AcpAdapter('cursor', 'Cursor', node, [join(FIXTURES, 'fake-acp.mjs')]),
    kiro: new AcpAdapter('kiro', 'Kiro', node, [join(FIXTURES, 'fake-acp.mjs')]),
    antigravity: new AcpAdapter('antigravity', 'Antigravity', node, [join(FIXTURES, 'fake-acp.mjs')], true),
    codex: new CodexAdapter(node, [join(FIXTURES, 'fake-codex.mjs')]),
  };
  const assertCwd = (c: string) => projects.assertCwd(c);
  let delegations: Delegations | null = null;
  let teams: Teams | undefined;
  const runner = new JobRunner(store, adapters, {
    actionAllowed: (s, k, command) => teams?.actionAllowed(s, k, command) ?? true,
    waitForAction: (s,k,command,signal) => teams?.waitForAction(s,k,command,signal) ?? Promise.resolve(true),
    maxJobs: cfg.maxJobs,
    agentPath: cfg.agentPath,
    emulatorLock: cfg.emulatorLock,
    assertCwd,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    owner: () => OWNER,
    mcpFor: (s, j) => delegations?.mcpFor(s, j) ?? [],
  });
  const terminal = new Terminal(store, runner, stateDir, cfg.agentPath, assertCwd);
  const results = new Results(store, reports, () => store.listSessions(20).map((s) => ({ id: s.id, cwd: s.cwd, title: s.title, project: s.project })));
  const models = { cursor:['cursor-test'], kiro: ['claude-opus-5.5', 'claude-haiku-5.5', 'bad-model'], codex: ['gpt-fake'], antigravity: ['gemini-3.8-flash-low'] } as const;
  const catalog = {
    get: async (a: keyof typeof models) => ({ available: true, models: models[a].map((id) => ({ id, name: id })), defaultModel: models[a][0], fetchedAt: Date.now() }),
  } as unknown as ModelCatalog;
  if (opts.teams) teams = new Teams(store, runner, { get: (a) => catalog.get(a), runtime: () => ({}), description: { agyDataDir: root, agyGeminiDir: root, bedrockRegion: 'us-west-2', bedrockProfile: null } } satisfies TeamProfiles);
  // The real tool server (TypeScript source run with node's type stripping) calling back to this test server.
  const baseUrl = { v: '' };
  delegations = new Delegations(store, () => runner, catalog, {
    get baseUrl() {
      return baseUrl.v;
    },
    teams,
    nodePath: process.execPath,
    scriptPath: join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'mcp-delegate.ts'),
  } as { baseUrl: string; nodePath: string; scriptPath: string });
  const publicDir = join(root, 'public');
  mkdirSync(publicDir, { recursive: true });
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>Companion Coding</title>');
  const app = createApp({ cfg, store, projects, runner, terminal, results, catalog, identify: testIdentify, owner: async () => OWNER, publicDir, tailnetHosts: [], delegations, teams, teamUsage:opts.teamUsage });
  runner.reconcile();
  const server = await listen(app, 'loopback', '127.0.0.1', 0);
  const port = (server.address() as { port: number }).port;
  baseUrl.v = `http://127.0.0.1:${port}`;

  const h: Harness = {
    root,
    teams,
    cfg,
    store,
    runner,
    server,
    port,
    cookie: '',
    csrf: '',
    call: (method, path, o = {}) =>
      new Promise((resolve, reject) => {
        const body = o.body === undefined ? undefined : JSON.stringify(o.body);
        const headers: Record<string, string> = { host: HOST, ...(o.login === null ? {} : { 'x-test-login': o.login ?? OWNER }), ...(h.cookie ? { cookie: h.cookie } : {}) };
        if (body !== undefined) headers['content-type'] = 'application/json';
        if (method !== 'GET' && h.csrf) headers['x-csrf-token'] = h.csrf;
        Object.assign(headers, o.headers ?? {});
        for (const [k, v] of Object.entries(headers)) if (v === '') delete headers[k];
        const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let parsed: any = null;
            try {
              parsed = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed, text });
          });
        });
        r.on('error', reject);
        if (body !== undefined) r.write(body);
        r.end();
      }),
    bootstrap: async () => {
      const r = await h.call('GET', '/api/bootstrap');
      if (r.status !== 200) throw new Error(`bootstrap ${r.status} ${r.text}`);
      h.cookie = String(r.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
      h.csrf = r.body.csrf;
    },
    close: async (keep = false) => {
      await runner.shutdown();
      server.closeAllConnections();
      await new Promise((r) => server.close(() => r(null)));
      store.close();
      if (!keep) rmSync(root, { recursive: true, force: true });
    },
  };
  return h;
}

export async function waitFor<T>(fn: () => T | Promise<T>, ms = 10_000, step = 50): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, step));
  }
}

/** Reads an SSE stream until `until` returns true or the timeout passes. */
export function readSse(port: number, path: string, headers: Record<string, string>, until: (events: any[]) => boolean, ms = 5000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const events: any[] = [];
    const r = request({ host: '127.0.0.1', port, path, headers }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`sse ${res.statusCode}`));
      let buf = '';
      res.setEncoding('utf8');
      const done = () => {
        clearTimeout(t);
        r.destroy();
        resolve(events);
      };
      const t = setTimeout(done, ms);
      res.on('data', (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const id = /^id: (\d+)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data) events.push({ id: Number(id), ...JSON.parse(data) });
        }
        if (until(events)) done();
      });
    });
    r.on('error', (e) => (e.message.includes('socket hang up') ? resolve(events) : reject(e)));
    r.end();
  });
}
