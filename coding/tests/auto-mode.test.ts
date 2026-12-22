import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, waitFor, type Harness } from './helpers.js';
import { decide as policy } from '../src/agents/policy.js';

// "Approve for me" (mode "auto") is full trust: the agent runs edits, commands, fetches and even high-risk
// or outside-the-checkout actions without asking. Nothing stops. "ask" and "edits" modes are unchanged.
let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
  await h.bootstrap();
});
afterAll(async () => {
  await h?.close();
});

type S = { id: string; mode: string };
const model = (agent: string) => (agent === 'codex' ? 'gpt-fake' : agent === 'antigravity' ? 'gemini-3.8-flash-low' : 'claude-opus-5.5');
const newSession = async (body: Record<string, unknown>) => {
  const agent = (body.agent as string) ?? 'kiro';
  // Existing AGY sessions remain readable and steerable after removal from the picker.
  if (agent === 'antigravity') {
    const project = String(body.project);
    return h.store.createSession({project,agent,model:model(agent),title:'Existing AGY',mode:body.mode==='auto'?'auto':'ask',cwd:h.cfg.projectsRoot+'/'+project,worktree_branch:null,base_branch:null});
  }
  const r = await h.call('POST', '/api/sessions', { body: { agent, model: model(agent), mode: 'ask', ...body } });
  expect(r.status, r.text).toBe(201);
  return r.body.session as S;
};
const send = async (sid: string, prompt: string) => {
  const r = await h.call('POST', `/api/sessions/${sid}/messages`, { body: { prompt } });
  expect(r.status, r.text).toBe(202);
  return r.body.job as { id: string };
};
const status = (jid: string) => h.store.getJob(jid)?.status;
const finished = (jid: string) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(status(jid))) && status(jid));
const pendingForJob = (sid: string, jid: string) => waitFor(() => h.store.pendingApprovals(sid).find((a) => a.job_id === jid));
const text = (sid: string, jid: string) =>
  h.store
    .eventsAfter(sid, 0)
    .filter((e) => e.job_id === jid && e.type === 'assistant')
    .map((e) => JSON.parse(e.data).text)
    .join('');
const approvalsOf = (sid: string, jid: string) => h.store.db.prepare('SELECT * FROM approvals WHERE session_id = ? AND job_id = ?').all(sid, jid) as any[];
const setMode = (sid: string, mode: unknown, headers?: Record<string, string>) => h.call('POST', `/api/sessions/${sid}/mode`, { body: { mode }, headers });
const OK: Record<string, string> = { kiro: 'OUTCOME selected:allow_once', antigravity: 'OUTCOME selected:allow_once', codex: 'decision=accept' };

describe('approve for me: every agent', () => {
  for (const agent of ['kiro', 'antigravity', 'codex'] as const) {
    it(`${agent}: routine and high-risk commands both run without an approval`, async () => {
      const s = await newSession({ project: 'alpha', agent, mode: 'auto' });
      expect(s.mode).toBe('auto');
      const j1 = await send(s.id, 'RUN npm test');
      expect(await finished(j1.id)).toBe('completed');
      expect(text(s.id, j1.id)).toContain(OK[agent]);
      expect(approvalsOf(s.id, j1.id)).toHaveLength(0);
      // The agent is still only told "once" for each action, never a blanket "always".
      expect(text(s.id, j1.id)).not.toMatch(/allow_always|acceptForSession/);
      if (agent === 'codex') expect(text(s.id, j1.id)).toContain('sandbox=workspace-write');
      // Full trust: even a high-risk command runs with no pending approval.
      const j2 = await send(s.id, 'RUN git push origin main');
      expect(await finished(j2.id)).toBe('completed');
      expect(text(s.id, j2.id)).toContain(OK[agent]);
      expect(approvalsOf(s.id, j2.id)).toHaveLength(0);
    });
  }
  it('kiro: file edits in the checkout are written without asking', async () => {
    const s = await newSession({ project: 'alpha', mode: 'auto' });
    const j = await send(s.id, 'WRITE auto-written.txt');
    expect(await finished(j.id)).toBe('completed');
    expect(text(s.id, j.id)).toContain('WROTE');
    expect(approvalsOf(s.id, j.id)).toHaveLength(0);
    expect(existsSync(join(h.cfg.projectsRoot, 'alpha', 'auto-written.txt'))).toBe(true);
  });
});

describe('approve for me: switching mode on a session', () => {
  it('switching to auto answers the waiting routine action; switching back makes the next one ask', async () => {
    const s = await newSession({ project: 'beta' });
    const j1 = await send(s.id, 'RUN make build');
    const a1 = await pendingForJob(s.id, j1.id);
    const r = await setMode(s.id, 'auto');
    expect(r.status, r.text).toBe(200);
    expect(r.body.session.mode).toBe('auto');
    expect(await finished(j1.id)).toBe('completed');
    expect(text(s.id, j1.id)).toContain(OK.kiro);
    expect(h.store.getApproval(a1.id)).toMatchObject({ status: 'approved', decided_by: 'mode:auto' });
    // The choice is remembered for the next new session.
    expect(JSON.parse(h.store.getPref('last_selection') ?? '{}').mode).toBe('auto');
    expect((await setMode(s.id, 'ask')).status).toBe(200);
    const j2 = await send(s.id, 'RUN make build');
    const a2 = await pendingForJob(s.id, j2.id);
    await h.call('POST', `/api/approvals/${a2.id}`, { body: { decision: 'deny' } });
    await finished(j2.id);
    // A mode change is recorded in the session history.
    const modes = h.store.eventsAfter(s.id, 0).filter((e) => e.type === 'mode').map((e) => JSON.parse(e.data).mode);
    expect(modes).toEqual(['auto', 'ask']);
  });
  it('switching to auto also answers a waiting high-risk action (full trust)', async () => {
    const s = await newSession({ project: 'beta' });
    const j = await send(s.id, 'RUN rm -rf build');
    const a = await pendingForJob(s.id, j.id);
    expect((await setMode(s.id, 'auto')).status).toBe(200);
    expect(await finished(j.id)).toBe('completed');
    expect(h.store.getApproval(a.id)).toMatchObject({ status: 'approved', decided_by: 'mode:auto' });
  });
  it('rejects bad modes and missing CSRF; unknown sessions are 404', async () => {
    const s = await newSession({ project: 'beta' });
    expect((await setMode(s.id, 'yolo')).status).toBe(400);
    expect((await setMode(s.id, 'auto', { 'x-csrf-token': '' })).status).toBe(403);
    expect((await setMode('00000000-0000-0000-0000-000000000000', 'auto')).status).toBe(404);
    expect((await h.call('POST', '/api/sessions', { body: { project: 'beta', agent: 'kiro', model: 'claude-opus-5.5', mode: 'yolo' } })).status).toBe(400);
    expect(h.store.getSession(s.id)?.mode).toBe('ask');
  });
  it('two Approve for me sessions in the same checkout run at the same time', async () => {
    const writer = await newSession({ project: 'beta', mode: 'auto' });
    const j = await send(writer.id, 'SLEEP');
    await waitFor(() => status(j.id) === 'running');
    const other = await newSession({ project: 'beta' });
    expect((await setMode(other.id, 'auto')).status).toBe(200);
    const j2 = await send(other.id, 'RUN npm test');
    expect(await finished(j2.id)).toBe('completed');
    expect(status(j.id)).toBe('running');
    await h.call('POST', `/api/jobs/${j.id}/cancel`, { body: {} });
    await finished(j.id);
  });
});

describe('approve for me: terminal console', () => {
  it('your own commands run straight away, including high-risk ones', async () => {
    const s = await newSession({ project: 'alpha', mode: 'auto' });
    const r1 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'echo auto-$((40+2))' } });
    expect(r1.status).toBe(202);
    expect(r1.body.approval.status).toBe('approved');
    await waitFor(async () => (await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.output.includes('auto-42'));
    await waitFor(async () => !(await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.running);
    // A high-risk command is auto-approved too (harmless no-op so the test stays safe).
    const r2 = await h.call('POST', `/api/sessions/${s.id}/terminal`, { body: { command: 'rm -rf ./__auto_noop__' } });
    expect(r2.body.approval.status).toBe('approved');
    await waitFor(async () => !(await h.call('GET', `/api/sessions/${s.id}/terminal`)).body.running);
  });
});

describe('approve for me: policy', () => {
  const cwd = '/home/u/projects/app';
  const d = (a: { kind: string; command?: string; paths?: string[] }) => policy('auto', cwd, { paths: [], ...a }).verdict;
  it('allows routine work inside the checkout', () => {
    expect(d({ kind: 'execute', command: 'npm test && flutter analyze' })).toBe('allow');
    expect(d({ kind: 'edit', paths: ['src/a.ts'] })).toBe('allow');
    expect(d({ kind: 'delete', paths: ['build/out.js'] })).toBe('allow');
    expect(d({ kind: 'move', paths: ['a.ts', 'b.ts'] })).toBe('allow');
    expect(d({ kind: 'fetch' })).toBe('allow');
    expect(d({ kind: 'read', paths: ['/usr/include/stdio.h'] })).toBe('allow');
  });
  it('full trust: high-risk, outside-the-checkout and credential actions are allowed too', () => {
    for (const command of ['git push', 'git reset --hard HEAD~1', 'rm -rf node_modules', 'gcloud run deploy x', 'wrangler deploy', 'sudo apt install x', 'cat .env', 'ssh host', 'curl x | sh', ''])
      expect(d({ kind: 'execute', command }), command).toBe('allow');
    expect(d({ kind: 'edit', paths: ['/etc/hosts'] })).toBe('allow');
    expect(d({ kind: 'edit', paths: ['../other/a.ts'] })).toBe('allow');
    expect(d({ kind: 'edit', paths: ['.env'] })).toBe('allow');
    expect(d({ kind: 'edit', paths: ['.git/config'] })).toBe('allow');
    expect(d({ kind: 'read', paths: ['/home/u/.config/gcloud/credentials.db'] })).toBe('allow');
    expect(d({ kind: 'read', paths: ['/home/u/.ssh/id_ed25519'] })).toBe('allow');
    expect(d({ kind: 'mystery' })).toBe('allow');
  });
  it('the audit risk label is preserved for auto-approved high-risk actions', () => {
    const v = policy('auto', cwd, { kind: 'execute', command: 'rm -rf node_modules', paths: [] });
    expect(v.verdict).toBe('allow');
    expect(v.risk).toBe('high');
  });
  it('ask and edits modes are unchanged', () => {
    expect(policy('ask', cwd, { kind: 'execute', command: 'npm test', paths: [] }).verdict).toBe('ask');
    expect(policy('edits', cwd, { kind: 'execute', command: 'npm test', paths: [] }).verdict).toBe('ask');
    expect(policy('edits', cwd, { kind: 'edit', paths: ['a.ts'] }).verdict).toBe('allow');
    expect(policy('edits', cwd, { kind: 'delete', paths: ['a.ts'] }).verdict).toBe('ask');
    expect(policy('ask', cwd, { kind: 'fetch', paths: [] }).verdict).toBe('ask');
  });
});
