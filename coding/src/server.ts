import { voiceHandler } from './voice.js';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createReadStream, readFileSync, statSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Config } from './config.js';
import { PERMISSION_MODES, type Store, type SessionRow, type JobRow, type EventRow, type AgentId, type PermissionMode } from './db.js';
import { Projects, HttpError, repoStatus, fileDiff, branchLog, createWorktree, isInside, createProject } from './projects.js';
import type { JobRunner } from './jobs.js';
import { grantView } from './jobs.js';
import type { Terminal } from './terminal.js';
import type { Results } from './results.js';
import { ModelCatalog, MODEL_ID, CURSOR_MODEL_ID } from './agents/models.js';
import { SessionStore, csrfMatches, parseCookies, type Identify, type Identity } from './auth.js';
import { clip, redact } from './sanitize.js';
import type { Delegations } from './delegate.js';
import type { TeamUsageReader } from './team-usage.js';
import { type Teams, INDIVIDUAL_SLOTS } from './teams.js';
import type { UsageReader } from './usage.js';
import { hashToken } from './notify.js';
import { parseAttachments, saveAttachments, describeAttachments, MESSAGE_BODY_LIMIT } from './uploads.js';

export type Listener = 'loopback' | 'tailnet';

export interface Deps {
  cfg: Config;
  store: Store;
  projects: Projects;
  runner: JobRunner;
  terminal: Terminal;
  results: Results;
  catalog: ModelCatalog;
  identify: Identify;
  owner: () => Promise<string>;
  publicDir: string;
  /** host:port values accepted on the tailnet listener (e.g. 100.x.y.z:4518, name.ts.net:4518). */
  tailnetHosts: string[];
  /** "Ask another agent" tool backend (loopback only, per-job token). */
  delegations?: Delegations;
  usage?: UsageReader;
  teams?: Teams;
  teamUsage?: TeamUsageReader;
}

const AGENTS: Array<{ id: AgentId; name: string; permissions: string }> = [
  { id: 'kiro', name: 'Kiro', permissions: 'ACP: every tool call Kiro does not treat as read-only asks you first, unless the session is on "Approve for me". "Always approve" is remembered by this server for the exact scope shown; Kiro itself is only ever answered "allow once".' },
  { id: 'codex', name: 'Codex', permissions: 'Amazon Bedrock, the same provider and credentials as Team Codex. OS sandbox (read-only in Ask mode, workspace-write in Allow edits and Approve for me); untrusted commands and file changes ask you first. "Always approve" is remembered by this server; Codex is answered "accept" for one action at a time.' },
  { id: 'cursor', name: 'Cursor', permissions: 'Cursor uses read-only Ask mode. Allow edits and Approve for me enable Cursor agent mode, which can write files directly. Change permissions between turns.' },
];

function parseMode(v: unknown): PermissionMode {
  if (typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v)) return v as PermissionMode;
  throw new HttpError(400, 'mode must be ask, edits or auto');
}
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}

async function readJson(req: IncomingMessage, limit = 256 * 1024): Promise<any> {
  const ct = String(req.headers['content-type'] ?? '');
  if (!/^application\/json\b/i.test(ct)) throw new HttpError(415, 'Content-Type must be application/json');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'request too large');
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

export function eventView(e: EventRow) {
  let data: unknown;
  try {
    data = JSON.parse(e.data);
  } catch {
    data = e.data;
  }
  return { seq: e.seq, type: e.type, data, ts: e.ts, job_id: e.job_id };
}

function jobView(j: JobRow) {
  return { id: j.id, session_id: j.session_id, prompt: j.prompt, status: j.status, error: j.error, created_at: j.created_at, started_at: j.started_at, ended_at: j.ended_at, needs_emulator: Boolean(j.needs_emulator), stop_reason: j.stop_reason };
}

export function createApp(d: Deps) {
  const { cfg, store, projects, runner, terminal, results, catalog } = d;
  const sessions = new SessionStore(store.db);
  let projectCache: { at: number; list: unknown[] } | null = null;

  const voice = voiceHandler();
  const sessionView = (s: SessionRow) => {
    const jobs = store.jobsForSession(s.id);
    const last = jobs[jobs.length - 1];
    const pending = store.pendingApprovals(s.id).length;
    const status = pending ? 'waiting_approval' : (jobs.find((j) => j.status === 'running')?.status ?? jobs.find((j) => j.status === 'queued')?.status ?? last?.status ?? 'idle');
    return {
      id: s.id,
      project: s.project,
      agent: s.agent,
      model: s.model,
      title: s.title,
      mode: s.mode,
      status,
      created_at: s.created_at,
      updated_at: s.updated_at,
      worktree_branch: s.worktree_branch,
      base_branch: s.base_branch,
      worktree: s.worktree_branch ? s.cwd : null,
      last_seq: s.last_seq,
      pending_approvals: pending,
    };
  };

  async function projectList() {
    if (projectCache && Date.now() - projectCache.at < 15_000) return projectCache.list;
    projects.refresh();
    const list = await Promise.all(
      projects.all().map(async (p) => {
        if (p.disabled) return { id: p.id, name: p.id, branch: null, dirty: false, external: true, reason: p.disabled };
        try {
          const st = await repoStatus(p.path, projects.worktreeRoot());
          return { id: p.id, name: p.id, branch: st.branch, dirty: st.changes.length > 0, external: false, changes: st.changes.length, ahead: st.ahead, behind: st.behind, worktrees: st.worktrees.length - 1 };
        } catch {
          return { id: p.id, name: p.id, branch: null, dirty: false, external: false, reason: 'git status failed' };
        }
      }),
    );
    // Sporty is owner-designated as external even when no checkout exists here.
    for (const [name, reason] of Object.entries(cfg.external)) if (!list.some((p) => p.id === name)) list.push({ id: name, name, branch: null, dirty: false, external: true, reason });
    projectCache = { at: Date.now(), list };
    return list;
  }

  async function agentList() {
    return Promise.all(
      AGENTS.map(async (a) => {
        const m = await catalog.get(a.id);
        return { id: a.id, name: a.name, available: m.available, models: m.models, defaultModel: m.defaultModel, reason: m.reason, permissions: a.permissions };
      }),
    );
  }

  function getSessionOr404(id: string): SessionRow {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, 'bad session id');
    const s = store.getSession(id);
    if (!s) throw new HttpError(404, 'unknown session');
    return s;
  }

  function hostOk(req: IncomingMessage, listener: Listener): string | null {
    const host = String(req.headers.host ?? '').toLowerCase();
    // Serve may forward either the public name or the backend address as Host.
    if (listener === 'loopback') return cfg.publicHosts.includes(host) || host === `127.0.0.1:${cfg.port}` || host === `localhost:${cfg.port}` ? host : null;
    return d.tailnetHosts.includes(host) ? host : null;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, listener: Listener) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/health') return send(res, 200, { ok: true });
    if (path === '/health/features') return send(res, 200, { teamChat: Boolean(d.teams), teamChatVersion: 1 });

    // Loopback tool-server calls have their own checks (loopback socket, no Serve headers, running job token).
    if (path.startsWith('/internal/')) return internal(req, res, method, path, url, listener);
    const host = hostOk(req, listener);
    if (!host) return send(res, 421, { error: 'unknown host' });

    if (!path.startsWith('/api/')) return serveStatic(req, res, path);

    // ---- authentication: Tailscale identity must be the owner on every API call
    const ident: Identity | null = await d.identify(req, listener);
    if (!ident) return send(res, 401, { error: 'not reached through Tailscale' });
    const owner = await d.owner();
    if (ident.login.toLowerCase() !== owner.toLowerCase()) return send(res, 403, { error: 'this coding service only accepts its owner' });

    // Approve/Deny buttons in phone notifications. A background HTTP request from the ntfy app has no cookie or CSRF
    // token, so this route is authenticated by the owner's Tailscale identity (checked above) plus a one-time token
    // minted for that one approval. It sits before the cookie check on purpose and is the only route that does.
    const notifyMatch = /^\/api\/notify\/approvals\/([0-9a-f-]{36})\/(approve|deny)$/.exec(path);
    if (notifyMatch) {
      if (method !== 'POST') return send(res, 405, { error: 'POST only' });
      return notifyDecision(req, res, notifyMatch[1]!, notifyMatch[2] as 'approve' | 'deny', ident);
    }

    const secure = listener === 'loopback'; // Serve terminates HTTPS; the tailnet listener is plain HTTP over WireGuard
    const cookieName = secure ? '__Host-cc' : 'cc';
    const cookies = parseCookies(req.headers.cookie);
    let auth = sessions.get(cookies[cookieName]);
    if (auth && auth.login !== ident.login) auth = null;

    if (path === '/api/bootstrap' && method === 'GET') {
      const headers: Record<string, string> = {};
      if (!auth) {
        const created = sessions.create(ident.login);
        auth = { login: ident.login, csrf: created.csrf };
        headers['Set-Cookie'] = `${cookieName}=${created.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${14 * 86400}${secure ? '; Secure' : ''}`;
      }
      const [projectsOut, agentsOut] = await Promise.all([projectList(), agentList()]);
      let prefs: unknown = null;
      try {
        prefs = JSON.parse(store.getPref('last_selection') ?? 'null');
      } catch {}
      return send(
        res,
        200,
        { user: { login: ident.login, name: ident.name }, csrf: auth.csrf, projects: projectsOut, agents: agentsOut, sessions: (d.teams?.individualSessions() ?? store.listSessions()).map(sessionView), prefs, via: ident.via, maxJobs: cfg.maxJobs + INDIVIDUAL_SLOTS },
        headers,
      );
    }
    // Native Android download managers do not share the browser session cookie.
    // Artifact GETs remain authenticated by the verified owner Tailscale identity above.
    const artifactMatch = /^\/api\/artifacts\/(a[0-9a-f]{24})$/.exec(path);
    if (method === 'GET' && artifactMatch) return serveArtifact(res, artifactMatch[1]!);
    if (!auth) return send(res, 401, { error: 'session expired; reload to sign in again' });

    if (method !== 'GET' && method !== 'HEAD') {
      // CSRF: same-origin Origin when present, never cross-site fetch metadata, and the per-session token.
      const origin = req.headers.origin;
      const origins = secure ? cfg.publicHosts.map((h) => `https://${h}`) : d.tailnetHosts.map((h) => `http://${h}`);
      if (origin !== undefined && !origins.includes(origin)) return send(res, 403, { error: 'bad origin' });
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'cross-site request refused' });
      if (!csrfMatches(auth.csrf, req.headers['x-csrf-token'])) return send(res, 403, { error: 'bad or missing CSRF token' });
    }
    return route(req, res, method, path, url, ident);
  }

  function notifyDecision(req: IncomingMessage, res: ServerResponse, approvalId: string, decision: 'approve' | 'deny', ident: Identity) {
    // The ntfy app is not a browser: no Origin and no cross-site fetch metadata. Refuse anything that looks like one.
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'not a notification action' });
    const token = req.headers['x-notify-token'];
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return send(res, 403, { error: 'missing or invalid notification token' });
    const a = store.getApproval(approvalId);
    if (!a) return send(res, 404, { error: 'unknown approval' });
    if (a.status !== 'pending') return send(res, 409, { error: `already ${a.status}` });
    // Burn the token first: even if the decision below fails, the token cannot be used again.
    if (!store.consumeNotifyToken(approvalId, hashToken(token))) return send(res, 403, { error: 'missing or invalid notification token' });
    const err = runner.decide(approvalId, null, decision, ident.login);
    if (err) return send(res, /unknown/.test(err) ? 404 : 409, { error: err });
    return send(res, 200, { ok: true, decision });
  }

  /**
   * Calls from the "ask another agent" tool server. Loopback listener only, never through Serve (which adds the
   * Tailscale identity headers), and only with the token of a job that is running right now.
   */
  async function internal(req: IncomingMessage, res: ServerResponse, method: string, path: string, url: URL, listener: Listener) {
    try {
      const remote = req.socket.remoteAddress ?? '';
      if (listener !== 'loopback' || !/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote) || req.headers['tailscale-user-login'] || req.headers['x-forwarded-for'] || !d.delegations)
        return send(res, 403, { error: 'internal endpoint' });
      const job = d.delegations.verify(req.headers['x-delegate-job'], req.headers['x-delegate-token']);
      if (method === 'POST' && path === '/internal/delegate') return send(res, 200, await d.delegations.start(job.id, await readJson(req)));
      const m = /^\/internal\/delegate\/([0-9a-f-]{36})$/.exec(path);
      if (method === 'GET' && m) return send(res, 200, await d.delegations.status(m[1]!, url.searchParams.get('wait'), job.id));
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      const st = e instanceof HttpError ? e.status : 500;
      return send(res, st, { error: e instanceof HttpError ? e.message : 'internal error' });
    }
  }
  async function route(req: IncomingMessage, res: ServerResponse, method: string, path: string, url: URL, ident: Identity) {
    const seg = path.split('/').slice(2); // ['sessions', id, ...]
    const R = `${method} /${seg.map((s, i) => (i === 1 && seg.length > 1 && !(seg[0] === 'teams' && ['config','usage'].includes(s)) ? ':id' : s)).join('/')}`;
    switch (R) {
      case 'GET /teams/usage':
        if (!d.teamUsage) throw new HttpError(503,'Team usage will be available after the backend update');
        if (url.searchParams.has('team')) d.teams?.get(url.searchParams.get('team')!);
        return send(res,200,await d.teamUsage.get(url.searchParams.get('fresh')==='1',url.searchParams.get('team')??undefined));
      case 'GET /teams/config':
        if (!d.teams) throw new HttpError(503, 'Team workflow is unavailable');
        return send(res, 200, await d.teams.available());
      case 'GET /teams':
        return send(res, 200, { runs: d.teams?.list() ?? [] });
      case 'POST /teams': {
        if (!d.teams) throw new HttpError(503, 'Team workflow is unavailable');
        const b = await readJson(req, MESSAGE_BODY_LIMIT);
        const files = parseAttachments(b.attachments);
        if (cfg.maxJobs < 2) throw new HttpError(409, 'Team workflow needs CODING_MAX_JOBS of at least 2');
        const project = projects.get(b.project);
        if ((typeof b.prompt !== 'string' || !b.prompt.trim()) && !files.length) throw new HttpError(400, 'Describe the team task or attach an image');
        b.prompt = typeof b.prompt === 'string' ? b.prompt : '';
        if (b.prompt.length > 20000) throw new HttpError(413, 'Task too long');
        const mode = b.mode === undefined ? 'edits' : parseMode(b.mode);
        if (!Number.isInteger(b.max_passes ?? 2) || (b.max_passes ?? 2) < 1 || (b.max_passes ?? 2) > 5) throw new HttpError(400, 'max_passes must be 1 to 5');
        await d.teams.validateModels(b);
        await d.teamUsage?.assertAgyAvailable();
        let cwd = project.path; let branch: string | null = null; let base: string | null = null;
        if (b.worktree !== false) {
          const wt = await createWorktree(project, projects.worktreeRoot(), randomBytes(4).toString('hex'));
          cwd = wt.path; branch = wt.branch; base = wt.base;
        }
        const saved = await saveAttachments(projects.assertCwd(cwd), files);
        const attached = saved.map((f) => ({ name:f.name,kind:f.kind,mime:f.mime,path:f.path,abs:f.abs,textPath:f.textPath }));
        const shown = b.prompt.trim() || (files.every((f) => f.mime.startsWith('image/')) ? 'Have a look at this image' : 'Have a look at the attached file' + (files.length === 1 ? '' : 's'));
        const run = d.teams.create({project:project.id, title:clip(typeof b.title === 'string' && b.title.trim() ? b.title.trim() : b.prompt.trim() || files[0]?.name || 'AGY chat',120), prompt:shown + describeAttachments(saved), cwd, branch, base, mode, agy_model:b.agy_model,kiro_model:b.kiro_model ?? '',executor:b.executor,cursor_model:b.cursor_model,codex_model:b.codex_model,max_passes:b.max_passes ?? 2}, {chat:b.chat===true,files:attached,shown});
        return send(res,201,{run});
      }
      case 'GET /teams/:id':
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        return send(res,200,d.teams.view(seg[1]!));
      case 'GET /teams/:id/chat':
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        return send(res,200,d.teams.chat(seg[1]!));
      case 'GET /teams/:id/image': {
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        const run=d.teams.get(seg[1]!);
        const file=url.searchParams.get('path') ?? '';
        const mime=d.teams.uploadedImage(run.id,file);
        if (!mime) throw new HttpError(404,'Unknown chat image');
        const cwd=projects.assertCwd(run.cwd);
        const abs=realpathSync(resolve(cwd,file));
        if (!isInside(cwd,abs) || !statSync(abs).isFile()) throw new HttpError(404,'Unknown chat image');
        res.writeHead(200,{...SECURITY_HEADERS,'Content-Type':mime,'Cache-Control':'private, no-store'});
        return createReadStream(abs).pipe(res);
      }
      case 'POST /teams/:id/messages': {
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        const run=d.teams.get(seg[1]!);
        const b=await readJson(req,MESSAGE_BODY_LIMIT);
        const text=typeof b.prompt==='string' ? b.prompt.trim() : '';
        const files=parseAttachments(b.attachments);
        if (!text && !files.length) throw new HttpError(400,'Write a message or attach an image');
        if (text.length>20000) throw new HttpError(413,'Message too long');
        const status=!files.length && d.teams.statusQuestion(run.id,text);
        if(status)return send(res,200,status);
        await d.teamUsage?.assertAgyAvailable();
        const saved=await saveAttachments(projects.assertCwd(run.cwd),files);
        const shown=text || (files.every((f) => f.mime.startsWith('image/')) ? 'Have a look at this image' : 'Have a look at the attached file' + (files.length === 1 ? '' : 's'));
        const attached=saved.map((f)=>({name:f.name,kind:f.kind,mime:f.mime,path:f.path,abs:f.abs,textPath:f.textPath}));
        return send(res,202,await d.teams.message(run.id,shown+describeAttachments(saved),shown,attached));
      }
      case 'POST /teams/:id/settings': {
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        const b = await readJson(req);
        const updates = {
          ...(b.mode !== undefined ? {mode:parseMode(b.mode)} : {}),
          ...(b.max_passes !== undefined ? {max_passes:b.max_passes} : {}),
          ...(b.agy_model !== undefined ? {agy_model:b.agy_model} : {}),
          ...(b.executor !== undefined ? {executor:b.executor} : {}),
          ...(b.cursor_model !== undefined ? {cursor_model:b.cursor_model} : {}),
          ...(b.kiro_model !== undefined ? {kiro_model:b.kiro_model} : {}),
          ...(b.codex_model !== undefined ? {codex_model:b.codex_model} : {}),
        };
        return send(res,200,{run:await d.teams.configure(seg[1]!,updates,ident.login)});
      }
      case 'POST /teams/:id/handoff': {
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        const b=await readJson(req);
        return send(res,202,{run:d.teams.handoff(seg[1]!,b.lead)});
      }
      case 'POST /teams/:id/review':
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        await readJson(req);
        return send(res,202,{run:d.teams.review(seg[1]!)});
      case 'POST /teams/:id/cancel':
      case 'POST /teams/:id/resume': {
        if (!d.teams) throw new HttpError(404,'Team workflow is unavailable');
        await readJson(req);
        return send(res,200,{run:seg[2] === 'cancel' ? d.teams.cancel(seg[1]!) : d.teams.resume(seg[1]!)});
      }
      case 'GET /projects':
        projectCache = null;
        return send(res, 200, { projects: await projectList() });
      case 'POST /projects': {
        // New empty git project under the projects root, optionally with a private GitHub repo.
        const b = await readJson(req);
        const made = await createProject(cfg, b.name, { github: b.github === true, description: b.description });
        projectCache = null;
        const list = (await projectList()) as Array<{ id: string }>;
        return send(res, 201, { project: list.find((p) => p.id === made.id) ?? { id: made.id, name: made.id }, github: made.github ?? null });
      }
      case 'GET /agents':
        return send(res, 200, { agents: await agentList() });
      case 'GET /sessions':
        return send(res, 200, { sessions: (d.teams?.individualSessions() ?? store.listSessions()).map(sessionView) });
      case 'POST /sessions': {
        const b = await readJson(req);
        const project = projects.get(b.project);
        const agent = AGENTS.find((a) => a.id === b.agent);
        if (!agent) throw new HttpError(400, 'unknown agent');
        const cat = await catalog.get(agent.id);
        if (!cat.available) throw new HttpError(503, `${agent.name} is not available: ${cat.reason ?? 'unknown reason'}`);
        const model = b.model === undefined || b.model === null || b.model === '' ? cat.defaultModel : b.model;
        if (typeof model !== 'string' || !(agent.id==='cursor' ? CURSOR_MODEL_ID : MODEL_ID).test(model) || !cat.models.some((m) => m.id === model)) throw new HttpError(400, `model "${String(model).slice(0, 80)}" is not offered by ${agent.name}`);
        const mode: PermissionMode = b.mode === undefined ? 'ask' : parseMode(b.mode);
        const title = typeof b.title === 'string' && b.title.trim() ? clip(b.title.trim().replace(/[\r\n]+/g, ' '), 120) : `${project.id} · ${agent.name}`;
        let cwd = project.path;
        let worktree_branch: string | null = null;
        let base_branch: string | null = null;
        if (b.worktree === true) {
          const wt = await createWorktree(project, projects.worktreeRoot(), randomBytes(4).toString('hex'));
          cwd = wt.path;
          worktree_branch = wt.branch;
          base_branch = wt.base;
        }
        const s = store.createSession({ project: project.id, agent: agent.id, model, title, mode, cwd, worktree_branch, base_branch });
        store.setPref('last_selection', JSON.stringify({ project: project.id, agent: agent.id, model, mode }));
        store.setPref(`last_model:${agent.id}`, model);
        projectCache = null;
        return send(res, 201, { session: sessionView(s) });
      }
      case 'GET /sessions/:id': {
        const s = getSessionOr404(seg[1]!);
        const after = Math.max(0, s.last_seq - 2000);
        return send(res, 200, {
          session: sessionView(s),
          jobs: store.jobsForSession(s.id).map(jobView),
          events: store.eventsAfter(s.id, after, 2000).map(eventView),
          approvals: store.db.prepare('SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at DESC LIMIT 50').all(s.id).map((a: any) => runner.view(a)),
          events_truncated_before: after,
          grants: store.listGrants(s.id).map(grantView),
        });
      }
      case 'POST /teams/:id/voice': {
        if (!d.teams) throw new HttpError(503, 'Team workflow is unavailable');
        const id = seg[1]!;
        if (id !== 'draft') d.teams.get(id);
        return send(res, 200, await voice(`team:${id}`, await readJson(req, 90000)));
      }
      case 'POST /sessions/:id/voice': {
        const s = getSessionOr404(seg[1]!);
        return send(res, 200, await voice(s.id, await readJson(req, 90000)));
      }
      case 'POST /sessions/:id/messages': {
        const s = getSessionOr404(seg[1]!);
        if (d.teams?.forSession(s.id)) throw new HttpError(409, 'Use the Team screen to stop or resume this run');
        const b = await readJson(req, MESSAGE_BODY_LIMIT);
        const text = typeof b.prompt === 'string' ? b.prompt : '';
        const files = parseAttachments(b.attachments);
        if (!text.trim() && !files.length) throw new HttpError(400, 'prompt is required');
        if (text.length > 20_000) throw new HttpError(413, 'prompt too long (20000 characters max)');
        const cwd = projects.assertCwd(s.cwd);
        const saved = await saveAttachments(cwd, files);
        const shown = text.trim() || `(sent ${saved.length === 1 ? 'a file' : `${saved.length} files`})`;
        const prompt = (text.trim() || 'Have a look at the attached file' + (saved.length === 1 ? '.' : 's.')) + describeAttachments(saved);
        const attached = saved.map((f) => ({ name: f.name, kind: f.kind, mime: f.mime, path: f.path, abs: f.abs, textPath: f.textPath }));
        // Sent while the agent works: steer the running turn instead of queueing behind it.
        if (b.steer === true) {
          const r = await runner.steer(s, prompt, shown, attached);
          if (r) return send(res, 202, { job: jobView(r.job), steered: r.how });
        }
        const job = runner.enqueue(s, prompt, b.needsEmulator === true, { shown, files: attached });
        return send(res, 202, { job: jobView(job) });
      }
      case 'GET /usage': {
        if (!d.usage) throw new HttpError(503, 'usage is not available');
        const session = url.searchParams.get('session') || undefined;
        if (session) getSessionOr404(session);
        if (d.teamUsage) await d.teamUsage.cost.backfill();
        return send(res, 200, { usage: (await d.usage.get(url.searchParams.get('fresh') === '1')).filter(a=>a.agent!=='antigravity'), gpt: d.teamUsage?.cost.summary(undefined, session) ?? null });
      }
      case 'POST /sessions/:id/mode': {
        // "Ask", "Allow edits" or "Approve for me"; applies from the next action, also mid-turn.
        const s = getSessionOr404(seg[1]!);
        const b = await readJson(req);
        if (d.teams?.forSession(s.id)) throw new HttpError(409, 'Change permissions in Team settings');
        const err = runner.setMode(s.id, parseMode(b.mode), ident.login);
        if (err) throw new HttpError(err === 'unknown session' ? 404 : 409, err);
        let prev: Record<string, unknown> = {};
        try {
          prev = JSON.parse(store.getPref('last_selection') ?? '{}') ?? {};
        } catch {}
        store.setPref('last_selection', JSON.stringify({ ...prev, mode: b.mode }));
        return send(res, 200, { session: sessionView(store.getSession(s.id)!) });
      }
      case 'GET /sessions/:id/events':
        return sse(req, res, getSessionOr404(seg[1]!), url);
      case 'GET /sessions/:id/approvals': {
        const s = getSessionOr404(seg[1]!);
        return send(res, 200, { approvals: store.db.prepare('SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at DESC LIMIT 100').all(s.id).map((a: any) => runner.view(a)) });
      }
      case 'GET /sessions/:id/grants': {
        const s = getSessionOr404(seg[1]!);
        const audit = store.grantAudit(s.id, 50).map((a) => ({ ts: a.ts, event: a.event, label: a.label, approval_id: a.approval_id, job_ref: a.job_ref }));
        return send(res, 200, { grants: store.listGrants(s.id).map(grantView), audit });
      }
      case 'GET /sessions/:id/diff': {
        const s = getSessionOr404(seg[1]!);
        const cwd = projects.assertCwd(s.cwd);
        const file = url.searchParams.get('file') ?? undefined;
        const [st, df] = await Promise.all([repoStatus(cwd, projects.worktreeRoot()), fileDiff(cwd, file)]);
        const log = s.worktree_branch && s.base_branch ? await branchLog(cwd, s.base_branch) : '';
        const review = s.worktree_branch
          ? `This session works in its own git worktree on branch ${s.worktree_branch} (from ${s.base_branch}). Nothing is merged or pushed automatically.\nReview on the VM:\n  git -C ${cwd} status\n  git -C ${cwd} diff\n  git -C ${projects.get(s.project).path} log --oneline ${s.base_branch}..${s.worktree_branch}\nTo take the work: commit inside the worktree, then merge ${s.worktree_branch} yourself.`
          : 'Changes are in the project checkout itself. Nothing is committed or pushed automatically.';
        return send(res, 200, {
          branch: st.branch ?? '(detached)',
          head: st.head,
          upstream: st.upstream,
          ahead: st.ahead,
          behind: st.behind,
          files: st.changes.map((c) => ({ path: c.path, status: c.status, staged: c.staged, untracked: c.untracked })),
          diff: df.diff,
          truncated: df.truncated,
          worktree: s.worktree_branch ? cwd : undefined,
          base_branch: s.base_branch,
          log: redact(log),
          review,
        });
      }
      case 'GET /results':
        return send(res, 200, { results: results.list() });
      case 'GET /sessions/:id/terminal':
        return send(res, 200, terminal.output(getSessionOr404(seg[1]!)));
      case 'POST /sessions/:id/terminal': {
        const s = getSessionOr404(seg[1]!);
        const b = await readJson(req);
        if (d.teams?.forSession(s.id)) throw new HttpError(409, 'Team sessions do not accept separate terminal commands');
        const a = terminal.submit(s, b.command);
        return send(res, 202, { approval: runner.view(a) });
      }
      case 'POST /sessions/:id/terminal/cancel': {
        const s = getSessionOr404(seg[1]!);
        return send(res, 200, { ok: terminal.cancel(s.id) });
      }
      default:
        break;
    }
    // Routes whose second segment is not a session id.
    if (method === 'POST' && seg[0] === 'jobs' && seg.length === 3 && seg[2] === 'cancel') {
      const id = seg[1]!;
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, 'bad job id');
      await readJson(req).catch((e) => {
        if (e instanceof HttpError && e.status === 415) return {}; // empty bodies are fine here
        throw e;
      });
      const j = store.getJob(id);
      if (!j) throw new HttpError(404, 'unknown job');
      if (!runner.cancel(id)) throw new HttpError(409, `job is already ${j.status}`);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && seg[0] === 'approvals' && seg.length === 2) {
      const id = seg[1]!;
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, 'bad approval id');
      const b = await readJson(req);
      // approve = this action once; always = remember the exact scope shown on the card for this session; deny.
      if (b.decision !== 'approve' && b.decision !== 'always' && b.decision !== 'deny') throw new HttpError(400, 'decision must be approve, always or deny');
      // Optional binding: a client may name the session it is looking at; a mismatch is refused.
      const scope = typeof b.session_id === 'string' ? b.session_id : null;
      const err = runner.decide(id, scope, b.decision, ident.login);
      if (err) throw new HttpError(409, err);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && seg[0] === 'grants' && seg.length === 3 && seg[2] === 'revoke') {
      const id = seg[1]!;
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, 'bad grant id');
      const b = await readJson(req);
      const scope = typeof b.session_id === 'string' ? b.session_id : null;
      const err = runner.revokeGrant(id, scope, ident.login);
      if (err) throw new HttpError(err === 'unknown grant' ? 404 : 409, err);
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && seg[0] === 'artifacts' && seg.length === 2) return serveArtifact(res, seg[1]!);
    throw new HttpError(404, 'not found');
  }

  function sse(req: IncomingMessage, res: ServerResponse, s: SessionRow, url: URL) {
    const fromQuery = Number(url.searchParams.get('after') ?? NaN);
    const fromHeader = Number(req.headers['last-event-id'] ?? NaN);
    let last = Number.isFinite(fromHeader) ? fromHeader : Number.isFinite(fromQuery) ? fromQuery : 0;
    last = Math.max(0, Math.floor(last));
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const write = (e: EventRow) => {
      if (e.seq <= last) return;
      last = e.seq;
      res.write(`event: message\nid: ${e.seq}\ndata: ${JSON.stringify(eventView(e))}\n\n`);
    };
    const live: EventRow[] = [];
    let replaying = true;
    const off = store.onEvent((e) => {
      if (e.session_id !== s.id) return;
      if (replaying) live.push(e);
      else write(e);
    });
    // Backlog from the database, then whatever arrived meanwhile.
    for (;;) {
      const batch = store.eventsAfter(s.id, last, 1000);
      for (const e of batch) write(e);
      if (batch.length < 1000) break;
    }
    for (const e of live) write(e);
    replaying = false;
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    const close = () => {
      clearInterval(ping);
      off();
    };
    req.on('close', close);
    res.on('error', close);
  }

  function serveArtifact(res: ServerResponse, id: string) {
    const f = results.resolve(id);
    if (!f) throw new HttpError(404, 'unknown artifact');
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      'Content-Type': f.mime,
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; sandbox",
      'Content-Disposition': `${f.mime.startsWith('application/') ? 'attachment' : 'inline'}; filename="${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
    };
    if (f.text) {
      res.writeHead(200, headers);
      res.end(redact(readFileSync(f.abs, 'utf8')));
      return;
    }
    headers['Content-Length'] = String(statSync(f.abs).size);
    res.writeHead(200, headers);
    createReadStream(f.abs).pipe(res);
  }

  const STATIC_MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.webmanifest': 'application/manifest+json',
    '.json': 'application/json',
    '.woff2': 'font/woff2',
  };

  function serveStatic(req: IncomingMessage, res: ServerResponse, path: string) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    const rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
    // Plain file names in coding/public (one optional sub-folder), no dotfiles, no traversal.
    if (!/^([A-Za-z0-9_-]+\/)?[A-Za-z0-9_.-]+$/.test(rel) || rel.split('/').some((p) => p.startsWith('.'))) return send(res, 404, { error: 'not found' });
    const abs = resolve(d.publicDir, rel);
    const mime = STATIC_MIME[extname(abs).toLowerCase()];
    if (!mime || !isInside(d.publicDir, abs) || !existsSync(abs) || !statSync(abs).isFile()) {
      if (rel === 'index.html') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Companion Coding</title><p>The Companion Coding service is running, but the web client (coding/public) is not installed yet.</p>');
      }
      return send(res, 404, { error: 'not found' });
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': mime, 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    createReadStream(abs).pipe(res);
  }

  return async (req: IncomingMessage, res: ServerResponse, listener: Listener) => {
    try {
      await handle(req, res, listener);
    } catch (e) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error('request failed:', redact(String((e as Error)?.stack ?? e)).slice(0, 2000));
      send(res, 500, { error: 'internal error' });
    }
  };
}

export function listen(handler: ReturnType<typeof createApp>, listener: Listener, host: string, port: number): Promise<Server> {
  const srv = createServer((req, res) => void handler(req, res, listener));
  srv.requestTimeout = 0; // SSE streams are long-lived
  srv.headersTimeout = 20_000;
  return new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, host, () => res(srv));
  });
}
