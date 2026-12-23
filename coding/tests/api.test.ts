import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, waitFor, readSse, HOST, OWNER, type Harness } from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
});
afterAll(async () => {
  await h.close();
});

const newSession = async (body: Record<string, unknown>) => {
  const r = await h.call('POST', '/api/sessions', { body: { agent: 'cursor', model: 'cursor-test', ...body } });
  expect(r.status, r.text).toBe(201);
  return r.body.session as { id: string; worktree_branch: string | null; worktree: string | null };
};
const send = async (sid: string, prompt: string) => {
  const r = await h.call('POST', `/api/sessions/${sid}/messages`, { body: { prompt } });
  expect(r.status, r.text).toBe(202);
  return r.body.job as { id: string; status: string };
};
const jobStatus = async (jid: string) => h.store.getJob(jid)?.status;
const finished = (jid: string) => waitFor(async () => ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(await jobStatus(jid))) && (await jobStatus(jid)));
const events = (sid: string) => h.store.eventsAfter(sid, 0).map((e) => ({ ...e, data: JSON.parse(e.data) }));
const pendingFor = (sid: string) => waitFor(() => h.store.pendingApprovals(sid)[0]);

describe('authentication, origin and CSRF', () => {
  it('health is public and minimal', async () => {
    const r = await h.call('GET', '/health', { login: null, headers: { host: 'anything' } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
  });
  it('refuses requests without Tailscale identity, from non-owners, or for unknown hosts', async () => {
    expect((await h.call('GET', '/api/bootstrap', { login: null })).status).toBe(401);
    expect((await h.call('GET', '/api/bootstrap', { login: 'intruder@example.com' })).status).toBe(403);
    expect((await h.call('GET', '/api/bootstrap', { headers: { host: 'evil.example' } })).status).toBe(421);
  });
  it('bootstrap sets an HttpOnly SameSite=Strict Secure cookie and returns a CSRF token and real data', async () => {
    const r = await h.call('GET', '/api/bootstrap');
    expect(r.status).toBe(200);
    const c = String(r.headers['set-cookie']?.[0]);
    expect(c).toMatch(/^__Host-cc=/);
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Strict/);
    expect(c).toMatch(/Secure/);
    expect(r.body.user.login).toBe(OWNER);
    expect(r.body.csrf).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(r.body.agents.map((a: any) => a.id)).toEqual(['antigravity', 'cursor']);
    expect(r.body.agents.find((a: any) => a.id === 'antigravity').defaultModel).toBe('gemini-3.8-flash-low');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    await h.bootstrap();
  });
  it('requires the cookie for API calls and the CSRF token + same origin for mutations', async () => {
    const saved = h.cookie;
    h.cookie = '';
    expect((await h.call('GET', '/api/sessions')).status).toBe(401);
    h.cookie = saved;
    expect((await h.call('GET', '/api/sessions')).status).toBe(200);
    const body = { project: 'alpha', agent: 'antigravity', model: 'gemini-3.8-flash-low' };
    expect((await h.call('POST', '/api/sessions', { body, headers: { 'x-csrf-token': '' } })).status).toBe(403);
    expect((await h.call('POST', '/api/sessions', { body, headers: { 'x-csrf-token': 'wrong' } })).status).toBe(403);
    expect((await h.call('POST', '/api/sessions', { body, headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await h.call('POST', '/api/sessions', { body, headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await h.call('POST', '/api/sessions', { body, headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await h.call('POST', '/api/sessions', { body, headers: { origin: `https://${HOST}` } })).status).toBe(201);
    // A cookie minted for someone else is not accepted for the owner.
    expect((await h.call('GET', '/api/sessions', { login: 'intruder@example.com' })).status).toBe(403);
  });
});

describe('project allowlist', () => {
  it('lists real repos, hides cloudflare, symlinks and non-repos, and shows sporty as external', async () => {
    const r = await h.call('GET', '/api/projects');
    const ids = r.body.projects.map((p: any) => p.id);
    expect(ids).toContain('alpha');
    expect(ids).toContain('beta');
    expect(ids).not.toContain('cloudflare');
    expect(ids).not.toContain('evil');
    expect(ids).not.toContain('not-a-repo');
    const sporty = r.body.projects.find((p: any) => p.id === 'sporty');
    expect(sporty.external).toBe(true);
    expect(r.body.projects.find((p: any) => p.id === 'alpha')).toMatchObject({ branch: 'main', dirty: false, external: false });
  });
  it('rejects traversal, symlinks, excluded, external and injection-shaped project names', async () => {
    for (const project of ['../alpha', '/etc', 'evil', 'cloudflare', 'alpha;rm -rf /', '$(id)', 'alpha/../beta', '']) {
      const r = await h.call('POST', '/api/sessions', { body: { project, agent: 'antigravity', model: 'gemini-3.8-flash-low' } });
      expect([400, 404], `${project}: ${r.text}`).toContain(r.status);
    }
    expect((await h.call('POST', '/api/sessions', { body: { project: 'sporty', agent: 'antigravity', model: 'gemini-3.8-flash-low' } })).status).toBe(403);
  });
  it('rejects unknown/removed agents and models not offered by the CLI', async () => {
    for (const removed of ['claude', 'kiro', 'codex']) {
      expect((await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: removed, model: 'x' } })).status).toBe(400);
    }
    expect((await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: 'antigravity', model: 'gpt-fake' } })).status).toBe(400);
    expect((await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: 'cursor', model: '--trust-all-tools' } })).status).toBe(400);
  });
});

describe('sessions, streaming and reconnect', () => {
  it('streams a reply as events, redacts secrets, drops thoughts and completes the job', async () => {
    const s = await newSession({ project: 'alpha' });
    const j = await send(s.id, 'hello there');
    expect(await finished(j.id)).toBe('completed');
    const ev = events(s.id);
    expect(ev[0]).toMatchObject({ type: 'user', data: { text: 'hello there' } });
    const text = ev.filter((e) => e.type === 'assistant').map((e) => e.data.text).join('');
    expect(text).toContain('echo: hello there');
    expect(text).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(JSON.stringify(ev)).not.toContain('SECRET THOUGHT');
    expect(ev.map((e) => e.type)).toContain('result');
    expect(ev.filter((e) => e.type === 'status').map((e) => e.data.status)).toEqual(['queued', 'running', 'completed']);
    expect(h.store.getSession(s.id)!.agent_session_id).toBe('fake-sess-1');
  });

  it('SSE replays from after=N and from Last-Event-ID without resubmitting, and delivers live events', async () => {
    const s = await newSession({ project: 'alpha' });
    const headers = { host: HOST, 'x-test-login': OWNER, cookie: h.cookie };
    const liveP = readSse(h.port, `/api/sessions/${s.id}/events?after=0`, headers, (e) => e.some((x) => x.type === 'result'));
    await new Promise((r) => setTimeout(r, 100));
    const j = await send(s.id, 'stream me');
    const live = await liveP;
    expect(live.map((e) => e.seq)).toEqual(live.map((_, i) => i + 1));
    expect(live.every((e) => e.id === e.seq)).toBe(true);
    await finished(j.id);
    const all = events(s.id);
    // Reconnect "phone": resume after seq 2 via Last-Event-ID.
    const resumed = await readSse(h.port, `/api/sessions/${s.id}/events`, { ...headers, 'last-event-id': '2' }, (e) => e.length >= all.length - 2, 2000);
    expect(resumed[0].seq).toBe(3);
    expect(resumed.length).toBe(all.length - 2);
    expect(h.store.jobsForSession(s.id).length).toBe(1); // nothing resubmitted
    const detail = await h.call('GET', `/api/sessions/${s.id}`);
    expect(detail.body.jobs[0].status).toBe('completed');
    expect(detail.body.events.length).toBe(all.length);
  });

  it('resumes the CLI conversation with session/load on the next turn and hides the replayed history', async () => {
    const s = await newSession({ project: 'beta' });
    await finished((await send(s.id, 'first')).id);
    await finished((await send(s.id, 'second')).id);
    const text = events(s.id).filter((e) => e.type === 'assistant').map((e) => e.data.text).join('');
    expect(text).toContain('echo: second');
    expect(text).not.toContain('REPLAYED HISTORY');
  });

  it('fails the job instead of silently falling back when the CLI rejects the model', async () => {
    const s = await newSession({ project: 'alpha', model: 'bad-model' });
    const j = await send(s.id, 'hi');
    expect(await finished(j.id)).toBe('failed');
    expect(h.store.getJob(j.id)!.error).toMatch(/rejected model "bad-model"/);
  });

  it('cancels a running job and kills the agent process group', async () => {
    const s = await newSession({ project: 'beta' });
    const j = await send(s.id, 'SLEEP');
    const pid = await waitFor(() => h.store.getJob(j.id)?.pid);
    const c = await h.call('POST', `/api/jobs/${j.id}/cancel`, { body: {} });
    expect(c.status, c.text).toBe(200);
    expect(await finished(j.id)).toBe('cancelled');
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 8000);
    expect((await h.call('POST', `/api/jobs/${j.id}/cancel`, { body: {} })).status).toBe(409);
  });
});

describe('approvals (server-enforced)', () => {
  it('ask mode: a file write waits for the owner; deny leaves no file, approve writes it', async () => {
    const s = await newSession({ project: 'alpha', mode: 'ask' });
    const file = join(h.cfg.projectsRoot, 'alpha', 'approval-probe.txt');
    const j1 = await send(s.id, 'WRITE approval-probe.txt');
    const a1 = await pendingFor(s.id);
    expect(a1).toMatchObject({ kind: 'edit', status: 'pending', job_id: j1.id });
    expect(a1.detail).toContain('approval-probe.txt');
    expect(existsSync(file)).toBe(false);
    expect(h.store.getSession(s.id) && (await h.call('GET', '/api/sessions')).body.sessions.find((x: any) => x.id === s.id).status).toBe('waiting_approval');
    expect((await h.call('POST', `/api/approvals/${a1.id}`, { body: { decision: 'deny' } })).status).toBe(200);
    expect(await finished(j1.id)).toBe('completed');
    expect(existsSync(file)).toBe(false);
    expect(events(s.id).filter((e) => e.type === 'assistant').map((e) => e.data.text).join('')).toContain('DENIED');
    // Deciding again is refused.
    expect((await h.call('POST', `/api/approvals/${a1.id}`, { body: { decision: 'approve' } })).status).toBe(409);

    const j2 = await send(s.id, 'WRITE approval-probe.txt');
    const a2 = await waitFor(() => h.store.pendingApprovals(s.id).find((a) => a.job_id === j2.id));
    // Bound to its session: a decision scoped to another session is refused.
    const other = await newSession({ project: 'beta' });
    expect((await h.call('POST', `/api/approvals/${a2.id}`, { body: { decision: 'approve', session_id: other.id } })).status).toBe(409);
    expect((await h.call('POST', `/api/approvals/${a2.id}`, { body: { decision: 'yes' } })).status).toBe(400);
    expect((await h.call('POST', `/api/approvals/${a2.id}`, { body: { decision: 'approve', session_id: s.id } })).status).toBe(200);
    expect(await finished(j2.id)).toBe('completed');
    expect(readFileSync(file, 'utf8')).toBe('hello\n');
    expect(h.store.getApproval(a2.id)).toMatchObject({ status: 'approved', decided_by: OWNER });
  });

  it('edits mode pre-authorises edits inside the checkout but never commands', async () => {
    const s = await newSession({ project: 'beta', mode: 'edits' });
    const j = await send(s.id, 'WRITE edits-ok.txt');
    expect(await finished(j.id)).toBe('completed');
    expect(existsSync(join(h.cfg.projectsRoot, 'beta', 'edits-ok.txt'))).toBe(true);
    expect(h.store.pendingApprovals(s.id)).toHaveLength(0);
    const j2 = await send(s.id, 'RUN git push origin main');
    const a = await pendingFor(s.id);
    expect(a).toMatchObject({ kind: 'execute', risk: 'high' });
    expect((await h.call('POST', `/api/approvals/${a.id}`, { body: { decision: 'deny' } })).status).toBe(200);
    await finished(j2.id);
    expect(events(s.id).map((e) => e.data?.text ?? '').join('')).toContain('OUTCOME selected:reject_once');
  });

  it('cancelling a job expires its pending approval and answers the agent with cancelled', async () => {
    const s = await newSession({ project: 'alpha' });
    const j = await send(s.id, 'RUN touch x');
    const a = await pendingFor(s.id);
    await h.call('POST', `/api/jobs/${j.id}/cancel`, { body: {} });
    expect(await finished(j.id)).toBe('cancelled');
    expect(h.store.getApproval(a.id)!.status).toBe('expired');
    expect((await h.call('POST', `/api/approvals/${a.id}`, { body: { decision: 'approve' } })).status).toBe(409);
  });

  it('antigravity: command approval round-trip in ask mode', async () => {
    const s = (await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: 'antigravity', model: 'gemini-3.8-flash-low' } })).body.session;
    const j = await send(s.id, 'RUN ls -la');
    const a = await pendingFor(s.id);
    expect(a.title).toContain('ls -la');
    await h.call('POST', `/api/approvals/${a.id}`, { body: { decision: 'approve' } });
    expect(await finished(j.id)).toBe('completed');
    const text = events(s.id).filter((e) => e.type === 'assistant').map((e) => e.data.text).join('');
    expect(text).toContain('OUTCOME selected:allow_once');
    expect(h.store.getSession(s.id)!.agent_session_id).toBe('fake-sess-1');
  });
});

describe('diff, worktrees and artifacts', () => {
  it('allows an owner download manager without a browser cookie while rejecting other identities', async () => {
    const file = join(h.cfg.reportsDir, 'build-artifacts', 'screenshots', 'download.apk');
    writeFileSync(file, Buffer.from([0x50, 0x4b, 3, 4]));
    const id = 'a' + createHash('sha256').update(file).digest('hex').slice(0, 24);
    const saved = h.cookie;
    h.cookie = '';
    try {
      const r = await h.call('GET', '/api/artifacts/' + id);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('application/vnd.android.package-archive');
      expect(r.headers['content-disposition']).toContain('attachment');
      expect((await h.call('GET', '/api/artifacts/' + id, { login: null })).status).toBe(401);
      expect((await h.call('GET', '/api/artifacts/' + id, { login: 'intruder@example.com' })).status).toBe(403);
      expect((await h.call('GET', '/api/artifacts/a000000000000000000000000')).status).toBe(404);
      expect((await h.call('GET', '/api/sessions')).status).toBe(401);
    } finally {
      h.cookie = saved;
    }
  });

  it('shows real changed files and diff; refuses files that are not in the change list', async () => {
    const s = await newSession({ project: 'alpha' });
    writeFileSync(join(h.cfg.projectsRoot, 'alpha', 'README.md'), '# hi\nchanged\n');
    const r = await h.call('GET', `/api/sessions/${s.id}/diff`);
    expect(r.status).toBe(200);
    expect(r.body.branch).toBe('main');
    expect(r.body.files.map((f: any) => f.path)).toContain('README.md');
    expect(r.body.diff).toContain('+changed');
    expect((await h.call('GET', `/api/sessions/${s.id}/diff?file=../../../etc/passwd`)).status).toBe(404);
  });
  it('worktree sessions get their own branch and leave the owner checkout alone', async () => {
    const before = readFileSync(join(h.cfg.projectsRoot, 'alpha', 'README.md'), 'utf8');
    const s = await newSession({ project: 'alpha', worktree: true, mode: 'edits' });
    expect(s.worktree_branch).toMatch(/^coding\/[0-9a-f]{8}$/);
    expect(s.worktree!.startsWith(join(h.cfg.stateDir, 'worktrees', 'alpha'))).toBe(true);
    await finished((await send(s.id, 'WRITE wt.txt')).id);
    const d = await h.call('GET', `/api/sessions/${s.id}/diff`);
    expect(d.body.branch).toBe(s.worktree_branch);
    expect(d.body.files.map((f: any) => f.path)).toEqual(['wt.txt']);
    expect(d.body.review).toContain(`git -C ${s.worktree}`);
    expect(existsSync(join(h.cfg.projectsRoot, 'alpha', 'wt.txt'))).toBe(false);
    expect(readFileSync(join(h.cfg.projectsRoot, 'alpha', 'README.md'), 'utf8')).toBe(before);
  });
  it('results show real reports; artifacts are allowlisted and redacted', async () => {
    const r = await h.call('GET', '/api/results');
    const report = r.body.results.find((x: any) => x.id === 'report:kiro-companion-builds.txt');
    expect(report.status).toBe('passed');
    expect(report.summary).toContain('PASS 97');
    const labels = report.artifacts.map((a: any) => a.label);
    expect(labels).toContain('build-artifacts/screenshots/companion-launch.png');
    const all = JSON.stringify(r.body);
    expect(all).not.toContain('logcat');
    expect(all).not.toContain('.env');
    expect(all).not.toContain('keystore');
    expect(all).not.toContain('link.png');
    const txt = report.artifacts.find((a: any) => a.mime === 'text/plain');
    const t = await h.call('GET', txt.url);
    expect(t.status).toBe(200);
    expect(t.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    const png = report.artifacts.find((a: any) => a.mime === 'image/png');
    const p = await h.call('GET', png.url);
    expect(p.headers['content-type']).toBe('image/png');
    expect(p.headers['x-content-type-options']).toBe('nosniff');
    expect((await h.call('GET', '/api/artifacts/a000000000000000000000000')).status).toBe(404);
    expect((await h.call('GET', '/api/artifacts/..%2F..%2Fetc%2Fpasswd')).status).toBe(404);
  });
  it('static files come only from the public dir', async () => {
    expect((await h.call('GET', '/', { login: null })).text).toContain('Companion Coding');
    expect((await h.call('GET', '/..%2Fstate%2Fcoding.db', { login: null })).status).toBe(404);
    expect((await h.call('GET', '/.env', { login: null })).status).toBe(404);
  });
});

describe('terminal console', () => {
  it('runs a command only after approval and persists output; denied commands never run', async () => {
    const s = await newSession({ project: 'beta' });
    const marker = join(h.cfg.projectsRoot, 'beta', 'term-marker');
    const r1 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'touch term-marker; echo hi-$((40+2))' } });
    expect(r1.status, r1.text).toBe(202);
    expect(r1.body.approval).toMatchObject({ kind: 'terminal', status: 'pending' });
    expect(existsSync(marker)).toBe(false);
    expect((await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo two' } })).status).toBe(409);
    await h.call('POST', `/api/approvals/${r1.body.approval.id}`, { body: { decision: 'deny' } });
    await waitFor(async () => (await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.output.includes('not run'));
    expect(existsSync(marker)).toBe(false);
    const r2 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'touch term-marker; echo hi-$((40+2))' } });
    await h.call('POST', `/api/approvals/${r2.body.approval.id}`, { body: { decision: 'approve' } });
    const out = await waitFor(async () => {
      const o = (await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.output as string;
      return o.includes('[exit 0]') && o;
    });
    expect(out).toContain('hi-42');
    expect(existsSync(marker)).toBe(true);
    expect(events(s.id).some((e) => e.type === 'terminal' && String(e.data.text).includes('hi-42'))).toBe(true);
  });
});
