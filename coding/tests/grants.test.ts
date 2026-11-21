import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHarness, waitFor, OWNER, type Harness } from './helpers.js';
import { actionScope, canonicalInside, commandNotRememberable, terminalScope } from '../src/grants.js';
import { Store } from '../src/db.js';
import { JobRunner } from '../src/jobs.js';

let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
  await h.bootstrap();
});
afterAll(async () => {
  await h?.close();
});

type S = { id: string };
const newSession = async (body: Record<string, unknown>, hh = h) => {
  const agent = (body.agent as string) ?? 'kiro';
  const model = agent === 'codex' ? 'gpt-fake' : agent === 'antigravity' ? 'gemini-3.8-flash-low' : 'claude-opus-5.5';
  const r = await hh.call('POST', '/api/sessions', { body: { agent, model, mode: 'ask', ...body } });
  expect(r.status, r.text).toBe(201);
  return r.body.session as S;
};
const send = async (sid: string, prompt: string, hh = h) => {
  const r = await hh.call('POST', `/api/sessions/${sid}/messages`, { body: { prompt } });
  expect(r.status, r.text).toBe(202);
  return r.body.job as { id: string };
};
const status = (jid: string, hh = h) => hh.store.getJob(jid)?.status;
const finished = (jid: string, hh = h) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(status(jid, hh))) && status(jid, hh));
const pendingForJob = (sid: string, jid: string, hh = h) => waitFor(() => hh.store.pendingApprovals(sid).find((a) => a.job_id === jid));
const text = (sid: string, jid: string, hh = h) =>
  hh.store
    .eventsAfter(sid, 0)
    .filter((e) => e.job_id === jid && e.type === 'assistant')
    .map((e) => JSON.parse(e.data).text)
    .join('');
const decide = (id: string, decision: string, extra: Record<string, unknown> = {}, hh = h) => hh.call('POST', `/api/approvals/${id}`, { body: { decision, ...extra } });
const approvalsOf = (sid: string, jid: string, hh = h) => hh.store.db.prepare('SELECT * FROM approvals WHERE session_id = ? AND job_id = ?').all(sid, jid) as any[];

const EXPECT_OK: Record<string, string> = { kiro: 'OUTCOME selected:allow_once', antigravity: 'OUTCOME selected:allow_once', codex: 'decision=accept' };

describe('remembered approvals: same behaviour for every agent adapter', () => {
  for (const agent of ['kiro', 'antigravity', 'codex'] as const) {
    it(`${agent}: always approve remembers the exact command for this session only; changed/denied/revoked ask again`, async () => {
      const s = await newSession({ project: 'alpha', agent });
      // Turn 1: the card offers "Always approve" with the exact scope.
      const j1 = await send(s.id, 'RUN npm test');
      const a1 = await pendingForJob(s.id, j1.id);
      const view = (await h.call('GET', `/api/sessions/${s.id}/approvals`)).body.approvals.find((x: any) => x.id === a1.id);
      expect(view.scope).toMatchObject({ rememberable: true });
      expect(view.scope.label).toContain('`npm test`');
      expect(view.scope.label).toContain('session folder');
      expect((await decide(a1.id, 'always')).status).toBe(200);
      expect(await finished(j1.id)).toBe('completed');
      expect(text(s.id, j1.id)).toContain(EXPECT_OK[agent]);
      // The agent is never told "always": ACP gets allow_once, Codex gets accept (not acceptForSession).
      expect(text(s.id, j1.id)).not.toMatch(/allow_always|acceptForSession/);
      const grants = (await h.call('GET', `/api/sessions/${s.id}/grants`)).body;
      expect(grants.grants).toHaveLength(1);
      expect(grants.grants[0]).toMatchObject({ kind: 'execute', project: 'alpha', uses: 0 });
      expect(grants.audit.map((a: any) => a.event)).toEqual(['grant_created']);

      // Turn 2: same exact command, new prompt turn: no pending approval, answered by the server grant.
      const j2 = await send(s.id, 'RUN npm test');
      expect(await finished(j2.id)).toBe('completed');
      expect(text(s.id, j2.id)).toContain(EXPECT_OK[agent]);
      const rows = approvalsOf(s.id, j2.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'approved' });
      expect(rows[0].decided_by).toMatch(/^grant:/);
      expect(h.runner.view(rows[0]).decision).toBe('grant');
      const g2 = (await h.call('GET', `/api/sessions/${s.id}/grants`)).body;
      expect(g2.grants[0].uses).toBe(1);
      expect(g2.audit.map((a: any) => a.event)).toEqual(['grant_used', 'grant_created']);
      expect(JSON.stringify(g2.audit)).not.toMatch(/target/);

      // Changed command (argument added, inner whitespace changed, chained) still asks.
      for (const changed of ['npm test -- --watch', 'npm  test', 'npm test && echo hi']) {
        const j = await send(s.id, `RUN ${changed}`);
        const a = await pendingForJob(s.id, j.id);
        expect((await decide(a.id, 'deny')).status).toBe(200);
        expect(await finished(j.id)).toBe('completed');
        expect(text(s.id, j.id)).not.toContain(EXPECT_OK[agent]);
      }
      // Deny never creates a grant.
      expect((await h.call('GET', `/api/sessions/${s.id}/grants`)).body.grants).toHaveLength(1);

      // Another session in the same project still asks; so does another project.
      for (const other of [await newSession({ project: 'alpha', agent }), await newSession({ project: 'beta', agent })]) {
        const j = await send(other.id, 'RUN npm test');
        const a = await pendingForJob(other.id, j.id);
        expect((await decide(a.id, 'approve')).status).toBe(200);
        expect(await finished(j.id)).toBe('completed');
        expect((await h.call('GET', `/api/sessions/${other.id}/grants`)).body.grants).toHaveLength(0);
      }

      // Revoke restores the prompt for future actions.
      const gid = g2.grants[0].id;
      expect((await h.call('POST', `/api/grants/${gid}/revoke`, { body: { session_id: s.id } })).status).toBe(200);
      expect((await h.call('POST', `/api/grants/${gid}/revoke`, { body: { session_id: s.id } })).status).toBe(409);
      expect((await h.call('GET', `/api/sessions/${s.id}/grants`)).body.grants).toHaveLength(0);
      const j3 = await send(s.id, 'RUN npm test');
      const a3 = await pendingForJob(s.id, j3.id);
      expect((await decide(a3.id, 'approve')).status).toBe(200);
      expect(await finished(j3.id)).toBe('completed');
      // "Approve once" does not create a grant either.
      expect((await h.call('GET', `/api/sessions/${s.id}/grants`)).body.grants).toHaveLength(0);
    });
  }
});

describe('remembered approvals: scope rules', () => {
  it('file edits are remembered per exact canonical path; other files still ask', async () => {
    const s = await newSession({ project: 'beta' });
    const j1 = await send(s.id, 'WRITE grant-a.txt');
    const a1 = await pendingForJob(s.id, j1.id);
    expect(h.runner.view(a1).scope.label).toBe('Agent edits to exactly grant-a.txt');
    expect((await decide(a1.id, 'always')).status).toBe(200);
    expect(await finished(j1.id)).toBe('completed');
    rmSync(join(h.cfg.projectsRoot, 'beta', 'grant-a.txt'));
    const j2 = await send(s.id, 'WRITE grant-a.txt');
    expect(await finished(j2.id)).toBe('completed');
    expect(readFileSync(join(h.cfg.projectsRoot, 'beta', 'grant-a.txt'), 'utf8')).toBe('hello\n');
    expect(h.store.pendingApprovals(s.id)).toHaveLength(0);
    const j3 = await send(s.id, 'WRITE grant-b.txt');
    const a3 = await pendingForJob(s.id, j3.id);
    await decide(a3.id, 'deny');
    expect(await finished(j3.id)).toBe('completed');
    expect(existsSync(join(h.cfg.projectsRoot, 'beta', 'grant-b.txt'))).toBe(false);
  });

  it('destructive, external and credential actions can only be approved once and are never covered by a routine grant', async () => {
    const s = await newSession({ project: 'alpha' });
    // Routine grant for `ls`.
    const j0 = await send(s.id, 'RUN ls');
    await decide((await pendingForJob(s.id, j0.id)).id, 'always');
    await finished(j0.id);
    for (const cmd of ['git push origin main', 'rm -rf build', 'curl https://example.com', 'cat .env', 'ls; rm -rf build', 'echo $GITHUB_TOKEN', 'gcloud run deploy']) {
      const j = await send(s.id, `RUN ${cmd}`);
      const a = await pendingForJob(s.id, j.id);
      const v = h.runner.view(a);
      expect(v.scope.rememberable, cmd).toBe(false);
      expect(v.scope.reason, cmd).toMatch(/only be approved once/);
      const r = await decide(a.id, 'always');
      expect(r.status, cmd).toBe(409);
      expect(r.body.error).toMatch(/only be approved once/);
      // Still pending: approve once works, and nothing is remembered.
      expect(h.store.getApproval(a.id)!.status).toBe('pending');
      expect((await decide(a.id, 'approve')).status).toBe(200);
      expect(await finished(j.id)).toBe('completed');
    }
    // Approving `git push` once doesn't cover the next one.
    const j = await send(s.id, 'RUN git push origin main');
    const a = await pendingForJob(s.id, j.id);
    await decide(a.id, 'deny');
    await finished(j.id);
    const g = (await h.call('GET', `/api/sessions/${s.id}/grants`)).body.grants;
    expect(g).toHaveLength(1);
    expect(g[0].label).toContain('`ls`');
  });

  it('an "always" decision also answers an action already waiting on the same scope; double submit is refused', async () => {
    const s = await newSession({ project: 'alpha' });
    const scope = terminalScope(join(h.cfg.projectsRoot, 'alpha'), 'make lint');
    const r1 = h.runner.requestApproval(s.id, 'terminal:t-1', { kind: 'terminal', title: 'Terminal: make lint', detail: '', risk: 'medium', scope });
    const r2 = h.runner.requestApproval(s.id, 'terminal:t-2', { kind: 'terminal', title: 'Terminal: make lint', detail: '', risk: 'medium', scope });
    const other = terminalScope(join(h.cfg.projectsRoot, 'alpha'), 'make lint-fix');
    const r3 = h.runner.requestApproval(s.id, 'terminal:t-3', { kind: 'terminal', title: 'Terminal: make lint-fix', detail: '', risk: 'medium', scope: other });
    expect((await decide(r1.approval.id, 'always')).status).toBe(200);
    expect((await decide(r1.approval.id, 'always')).status).toBe(409);
    expect(await r1.decision).toBe(true);
    expect(await r2.decision).toBe(true);
    expect(h.runner.view(h.store.getApproval(r2.approval.id)!)).toMatchObject({ status: 'approved', decision: 'grant' });
    expect(h.store.getApproval(r3.approval.id)!.status).toBe('pending');
    expect((await decide(r3.approval.id, 'deny')).status).toBe(200);
    expect(await r3.decision).toBe(false);
  });

  it('revoking needs CSRF and the right session; unknown grants are 404', async () => {
    const s = await newSession({ project: 'alpha' });
    const other = await newSession({ project: 'alpha' });
    const j = await send(s.id, 'RUN make');
    await decide((await pendingForJob(s.id, j.id)).id, 'always');
    await finished(j.id);
    const gid = (await h.call('GET', `/api/sessions/${s.id}/grants`)).body.grants[0].id;
    expect((await h.call('POST', `/api/grants/${gid}/revoke`, { body: {}, headers: { 'x-csrf-token': '' } })).status).toBe(403);
    expect((await h.call('POST', `/api/grants/${gid}/revoke`, { body: { session_id: other.id } })).status).toBe(409);
    expect((await h.call('POST', '/api/grants/00000000-0000-0000-0000-000000000000/revoke', { body: {} })).status).toBe(404);
    expect((await h.call('POST', `/api/grants/${gid}/revoke`, { body: {} })).status).toBe(200);
    // The session detail includes the active grants for the settings panel.
    expect((await h.call('GET', `/api/sessions/${s.id}`)).body.grants).toEqual([]);
  });
});

describe('terminal console: exact-command session grant', () => {
  it('always runs the same exact command without asking again; other commands and agent commands still ask', async () => {
    const s = await newSession({ project: 'beta' });
    const r1 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo grant-$((20+1))' } });
    expect(r1.body.approval).toMatchObject({ status: 'pending', scope: { rememberable: true } });
    expect(r1.body.approval.scope.label).toBe('Terminal command exactly `echo grant-$((20+1))` in the session folder');
    expect((await decide(r1.body.approval.id, 'always')).status).toBe(200);
    await waitFor(async () => (await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.output.includes('[exit 0]'));
    await waitFor(async () => !(await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.running);
    const r2 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo grant-$((20+1))' } });
    expect(r2.status).toBe(202);
    expect(r2.body.approval).toMatchObject({ status: 'approved', decision: 'grant' });
    await waitFor(async () => ((await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.output.match(/grant-21/g) ?? []).length >= 2);
    await waitFor(async () => !(await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.running);
    const r3 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo grant-$((20+2))' } });
    expect(r3.body.approval.status).toBe('pending');
    await decide(r3.body.approval.id, 'deny');
    await waitFor(async () => (await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.output.includes('not run'));
    // A terminal grant is not an agent-command grant.
    const j = await send(s.id, 'RUN echo grant-$((20+1))');
    const a = await pendingForJob(s.id, j.id);
    await decide(a.id, 'deny');
    await finished(j.id);
    // High-risk terminal commands are approve-once only.
    const r4 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'sudo ls' } });
    expect(r4.body.approval.scope.rememberable).toBe(false);
    expect((await decide(r4.body.approval.id, 'always')).status).toBe(409);
    await decide(r4.body.approval.id, 'deny');
  });
});

describe('remembered approvals survive a service restart', () => {
  it('a grant made before the restart answers the same action after it; revoked ones stay revoked', async () => {
    const a = await makeHarness();
    await a.bootstrap();
    const s = await newSession({ project: 'alpha' }, a);
    const j1 = await send(s.id, 'RUN flutter analyze', a);
    expect((await decide((await pendingForJob(s.id, j1.id, a)).id, 'always', {}, a)).status).toBe(200);
    await finished(j1.id, a);
    const t1 = await a.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo restart-ok' } });
    expect((await decide(t1.body.approval.id, 'always', {}, a)).status).toBe(200);
    await waitFor(async () => !(await a.call('GET', `/api/sessions/${s.id}/terminal`)).body.running && (await a.call('GET', `/api/sessions/${s.id}/terminal`)).body.output.includes('[exit 0]'));
    const root = a.root;
    await a.close(true);

    const b = await makeHarness({ root });
    try {
      await b.bootstrap();
      const j2 = await send(s.id, 'RUN flutter analyze', b);
      expect(await finished(j2.id, b)).toBe('completed');
      expect(b.store.pendingApprovals(s.id)).toHaveLength(0);
      expect(text(s.id, j2.id, b)).toContain('OUTCOME selected:allow_once');
      const t2 = await b.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo restart-ok' } });
      expect(t2.body.approval).toMatchObject({ status: 'approved', decision: 'grant' });
      await waitFor(async () => !(await b.call('GET', `/api/sessions/${s.id}/terminal`)).body.running);
      const gs = (await b.call('GET', `/api/sessions/${s.id}/grants`)).body.grants;
      expect(gs).toHaveLength(2);
      for (const g of gs) expect((await b.call('POST', `/api/grants/${g.id}/revoke`, { body: {} })).status).toBe(200);
    } finally {
      await b.close(true);
    }
    const c = await makeHarness({ root });
    try {
      await c.bootstrap();
      const j3 = await send(s.id, 'RUN flutter analyze', c);
      const p = await pendingForJob(s.id, j3.id, c);
      await decide(p.id, 'deny', {}, c);
      await finished(j3.id, c);
    } finally {
      await c.close();
    }
  });
});

describe('grant scope helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grant-scope-'));
  const proj = join(dir, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'a.ts'), '');
  mkdirSync(join(dir, 'outside'));
  symlinkSync(join(dir, 'outside'), join(proj, 'link-dir'));
  symlinkSync(join(dir, 'outside', 'x.ts'), join(proj, 'link-file.ts'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('canonicalises paths and rejects traversal, symlink escapes and outside paths', () => {
    expect(canonicalInside(proj, 'src/a.ts')).toEqual({ path: join(proj, 'src', 'a.ts') });
    expect(canonicalInside(proj, join(proj, 'src', 'new', 'b.ts'))).toEqual({ path: join(proj, 'src', 'new', 'b.ts') });
    expect(canonicalInside(proj, './src//a.ts')).toEqual({ path: join(proj, 'src', 'a.ts') });
    expect(canonicalInside(proj, 'src/../src/a.ts')).toMatchObject({ reason: expect.stringMatching(/\.\./) });
    expect(canonicalInside(proj, 'link-dir/evil.ts')).toMatchObject({ reason: expect.stringMatching(/outside/) });
    expect(canonicalInside(proj, 'link-file.ts')).toMatchObject({ reason: expect.stringMatching(/symlink/) });
    expect(canonicalInside(proj, '/etc/passwd')).toMatchObject({ reason: expect.stringMatching(/outside/) });
    expect(canonicalInside(proj, 'a\0b')).toMatchObject({ reason: 'invalid path' });
  });

  it('only routine, in-project actions are rememberable, as exact signatures', () => {
    expect(actionScope(proj, { kind: 'execute', command: '  npm test ', paths: [] }, 'medium')).toMatchObject({ rememberable: true, items: [{ kind: 'execute', target: JSON.stringify([proj, 'npm test', []]) }] });
    expect(actionScope(proj, { kind: 'execute', command: 'npm test', paths: ['/tmp'] }, 'medium').rememberable).toBe(false);
    // The working directory is part of the signature: same command elsewhere is a different scope.
    const inSrc = actionScope(proj, { kind: 'execute', command: 'npm test', paths: ['src'] }, 'medium');
    expect(inSrc.items[0]!.target).not.toBe(actionScope(proj, { kind: 'execute', command: 'npm test', paths: [proj] }, 'medium').items[0]!.target);
    expect(inSrc.label).toBe('Agent command exactly `npm test` in src');
    expect(actionScope(proj, { kind: 'execute', command: 'rm -rf x', paths: [] }, 'high').rememberable).toBe(false);
    expect(actionScope(proj, { kind: 'edit', paths: ['src/a.ts', 'src/b.ts'] }, 'medium')).toMatchObject({ rememberable: true, items: [{ target: join(proj, 'src/a.ts') }, { target: join(proj, 'src/b.ts') }] });
    expect(actionScope(proj, { kind: 'edit', paths: ['src/a.ts', 'link-dir/x'] }, 'medium').rememberable).toBe(false);
    for (const kind of ['delete', 'move', 'fetch', 'read', 'other']) expect(actionScope(proj, { kind, paths: ['src/a.ts'] }, 'medium').rememberable, kind).toBe(false);
    for (const c of ['wget x', 'ssh host', 'git fetch', 'export API_TOKEN=abc123', 'echo ${NVIDIA_API_KEY}', 'a\x07b']) expect(commandNotRememberable(c), c).not.toBeNull();
    for (const c of ['npm test', 'flutter test', 'git status', 'ls -la']) expect(commandNotRememberable(c), c).toBeNull();
  });

  it('owner binding: grants only match the verified owner, and only the owner can create them', async () => {
    const store = new Store(join(dir, 'owner.db'));
    let owner: string | null = OWNER;
    const runner = new JobRunner(store, {}, { maxJobs: 1, agentPath: '/usr/bin:/bin', emulatorLock: join(dir, 'lock'), assertCwd: (c) => c, owner: () => owner });
    const sess = store.createSession({ project: 'proj', agent: 'kiro', model: 'm', title: 't', mode: 'ask', cwd: proj, worktree_branch: null, base_branch: null });
    const scope = terminalScope(proj, 'make');
    const r1 = runner.requestApproval(sess.id, 'terminal:1', { kind: 'terminal', title: 't', detail: '', risk: 'medium', scope });
    expect(runner.decide(r1.approval.id, null, 'always', 'intruder@example.com')).toMatch(/verified owner/);
    expect(runner.decide(r1.approval.id, null, 'always', OWNER)).toBeNull();
    expect(await r1.decision).toBe(true);
    expect(runner.requestApproval(sess.id, 'terminal:2', { kind: 'terminal', title: 't', detail: '', risk: 'medium', scope }).approval.status).toBe('approved');
    owner = 'someone-else@example.com';
    expect(runner.requestApproval(sess.id, 'terminal:3', { kind: 'terminal', title: 't', detail: '', risk: 'medium', scope }).approval.status).toBe('pending');
    owner = null;
    expect(runner.requestApproval(sess.id, 'terminal:4', { kind: 'terminal', title: 't', detail: '', risk: 'medium', scope }).approval.status).toBe('pending');
    // Audit rows hold labels and ids only.
    const audit = store.grantAudit(sess.id);
    expect(audit.map((a) => a.event).sort()).toEqual(['grant_created', 'grant_used']);
    await runner.shutdown();
    store.close();
  });
});
