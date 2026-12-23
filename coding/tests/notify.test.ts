import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, waitFor, OWNER, type Harness } from './helpers.js';
import { NtfyNotifier, notifyConfigProblem, hashToken } from '../src/notify.js';
import { loadConfig } from '../src/config.js';

const TOPIC = 'test-topic-0123456789abcdef';
type Sent = { method: string; url: string; headers: Record<string, string>; body: any };

let h: Harness;
let sent: Sent[] = [];
let failNext = 0;

const fakeFetch = (async (url: string, init: any) => {
  if (failNext > 0) {
    failNext--;
    return new Response('boom', { status: 503 });
  }
  sent.push({ method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
  return new Response('{}', { status: 200 });
}) as unknown as typeof fetch;

beforeAll(async () => {
  h = await makeHarness();
  await h.bootstrap(); // the app session, used to start runs; the button taps below deliberately send neither its cookie nor its CSRF token
  new NtfyNotifier(h.store, { url: 'https://ntfy.test', topic: TOPIC, token: 'tk_secret', actionBase: 'https://coding.test', fetch: fakeFetch, retryDelayMs: 5 }).attach();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  sent = [];
  failNext = 0;
});

const newSession = async (body: Record<string, unknown>) => {
  const r = await h.call('POST', '/api/sessions', { body: { agent: 'cursor', model: 'cursor-test', ...body } });
  expect(r.status, r.text).toBe(201);
  return r.body.session as { id: string };
};
const send = async (sid: string, prompt: string) => {
  const r = await h.call('POST', `/api/sessions/${sid}/messages`, { body: { prompt } });
  expect(r.status, r.text).toBe(202);
  return r.body.job as { id: string };
};
const done = (jid: string) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(h.store.getJob(jid)?.status)) && h.store.getJob(jid)!.status);
const published = (pred: (b: any) => boolean) => waitFor(() => sent.find((s) => s.method === 'POST' && s.body && pred(s.body)));
const cleared = (seq: string) => waitFor(() => sent.find((s) => s.method === 'PUT' && s.url === `https://ntfy.test/${TOPIC}/${seq}/clear`));
/** What the ntfy app does when a button is tapped: the button's own method, URL and headers, with no cookie and no CSRF token. */
const tap = (action: any, opts: { login?: string | null; headers?: Record<string, string> } = {}) =>
  h.call(action.method, new URL(action.url).pathname, { login: opts.login, headers: { cookie: '', 'x-csrf-token': '', 'X-Notify-Token': action.headers['X-Notify-Token'], ...(opts.headers ?? {}) } });
const action = (b: any, label: string) => b.actions.find((a: any) => a.label === label);

describe('approval notifications with buttons', () => {
  it('Approve from the notification approves, clears it, and the run-finished notification follows', async () => {
    const s = await newSession({ project: 'alpha', mode: 'ask' });
    const j = await send(s.id, 'WRITE from-notification.txt');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    expect(n.headers.Authorization).toBe('Bearer tk_secret');
    expect(n.url).toBe('https://ntfy.test/');
    expect(n.body).toMatchObject({ topic: TOPIC, priority: 4, tags: ['lock'] });
    expect(n.body.title).toContain('alpha');
    expect(n.body.message).toContain('from-notification.txt');
    expect(n.body.actions.map((a: any) => [a.action, a.label, a.method, a.clear])).toEqual([['http', 'Approve', 'POST', true], ['http', 'Deny', 'POST', true]]);
    const file = join(h.cfg.projectsRoot, 'alpha', 'from-notification.txt');
    expect(existsSync(file)).toBe(false);

    const r = await tap(action(n.body, 'Approve'));
    expect(r.status, r.text).toBe(200);
    expect(await done(j.id)).toBe('completed');
    expect(readFileSync(file, 'utf8')).toBe('hello\n');
    expect(h.store.getApproval(n.body.sequence_id.slice('approval-'.length))).toMatchObject({ status: 'approved', decided_by: OWNER });
    await cleared(n.body.sequence_id);

    const fin = await published((b) => b.sequence_id === `job-${j.id}`);
    expect(fin.body).toMatchObject({ priority: 3, tags: ['white_check_mark'] });
    expect(fin.body.title).toBe('alpha · Cursor finished');
    expect(fin.body.message).toMatch(/Took \d+s/);
    expect(fin.body.actions).toBeUndefined();
  });

  it('Deny from the notification denies', async () => {
    const s = await newSession({ project: 'beta', mode: 'ask' });
    const j = await send(s.id, 'WRITE denied.txt');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    expect((await tap(action(n.body, 'Deny'))).status).toBe(200);
    expect(await done(j.id)).toBe('completed');
    expect(existsSync(join(h.cfg.projectsRoot, 'beta', 'denied.txt'))).toBe(false);
    expect(h.store.getApproval(n.body.sequence_id.slice(9))!.status).toBe('denied');
  });

  it('high-risk actions get the same buttons, at urgent priority, and Approve works', async () => {
    const s = await newSession({ project: 'alpha', mode: 'ask' });
    const j = await send(s.id, 'RUN git push origin main');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    expect(n.body).toMatchObject({ priority: 5, tags: ['rotating_light'] });
    expect(n.body.title).toMatch(/^High risk: /);
    expect(n.body.actions.map((a: any) => a.label)).toEqual(['Approve', 'Deny']);
    expect((await tap(action(n.body, 'Approve'))).status).toBe(200);
    expect(await done(j.id)).toBe('completed');
    expect(h.store.getApproval(n.body.sequence_id.slice(9))!.status).toBe('approved');
    expect(h.store.listGrants(s.id)).toHaveLength(0); // buttons never offer "always"
  });

  it('a token works once, only for its own approval, and only with the owner identity', async () => {
    const s = await newSession({ project: 'alpha', mode: 'ask' });
    const j = await send(s.id, 'RUN echo hi');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    const approve = action(n.body, 'Approve');
    // No identity, wrong person, no token, wrong token, browser-style origin.
    expect((await tap(approve, { login: null })).status).toBe(401);
    expect((await tap(approve, { login: 'intruder@example.com' })).status).toBe(403);
    expect((await tap(approve, { headers: { 'X-Notify-Token': '' } })).status).toBe(403);
    expect((await tap(approve, { headers: { 'X-Notify-Token': 'x'.repeat(43) } })).status).toBe(403);
    expect((await tap(approve, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await tap(approve, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await h.call('GET', new URL(approve.url).pathname)).status).toBe(405);
    expect(h.store.getApproval(n.body.sequence_id.slice(9))!.status).toBe('pending');
    // Another approval's token does not open this one.
    const s2 = await newSession({ project: 'beta', mode: 'ask' });
    const j2 = await send(s2.id, 'RUN echo other');
    const n2 = await waitFor(() => sent.find((x) => x.body?.sequence_id?.startsWith('approval-') && x.body.sequence_id !== n.body.sequence_id));
    expect((await tap(approve, { headers: { 'X-Notify-Token': n2.body.actions[0].headers['X-Notify-Token'] } })).status).toBe(403);
    // The real token works once; the second tap (same or the other button) is refused.
    expect((await tap(approve)).status).toBe(200);
    expect((await tap(approve)).status).toBe(409);
    expect((await tap(action(n.body, 'Deny'))).status).toBe(409);
    expect(await done(j.id)).toBe('completed');
    expect((await tap(action(n2.body, 'Deny'))).status).toBe(200);
    expect(await done(j2.id)).toBe('completed');
  });

  it('only the hash of the token is stored', async () => {
    const s = await newSession({ project: 'alpha', mode: 'ask' });
    const j = await send(s.id, 'RUN echo hashed');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    const token = action(n.body, 'Approve').headers['X-Notify-Token'];
    const row = h.store.db.prepare('SELECT * FROM notify_tokens WHERE approval_id = ?').get(n.body.sequence_id.slice(9)) as any;
    expect(row.token_hash).toBe(hashToken(token));
    expect(JSON.stringify(row)).not.toContain(token);
    await tap(action(n.body, 'Deny'));
    await done(j.id);
  });

  it('an approval answered in the app clears its notification and the buttons then refuse', async () => {
    const s = await newSession({ project: 'alpha', mode: 'ask' });
    const j = await send(s.id, 'RUN echo in-app');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    const id = n.body.sequence_id.slice(9);
    expect((await h.call('POST', `/api/approvals/${id}`, { body: { decision: 'approve' } })).status).toBe(200);
    await cleared(n.body.sequence_id);
    expect((await tap(action(n.body, 'Approve'))).status).toBe(409);
    expect(await done(j.id)).toBe('completed');
  });

  it('cancelling a run that waits for approval clears the notification', async () => {
    const s = await newSession({ project: 'beta', mode: 'ask' });
    const j = await send(s.id, 'RUN echo cancelled');
    const n = await published((b) => b.sequence_id?.startsWith('approval-'));
    expect((await h.call('POST', `/api/jobs/${j.id}/cancel`, { body: {} })).status).toBeLessThan(300);
    await cleared(n.body.sequence_id);
    expect(await done(j.id)).toBe('cancelled');
    const fin = await published((b) => b.sequence_id === `job-${j.id}`);
    expect(fin.body).toMatchObject({ priority: 2, tags: ['stop_sign'] });
  });

  it('actions that need no approval send nothing but the finished notification', async () => {
    const s = await newSession({ project: 'alpha', mode: 'auto' });
    const j = await send(s.id, 'WRITE auto-ok.txt');
    expect(await done(j.id)).toBe('completed');
    await published((b) => b.sequence_id === `job-${j.id}`);
    expect(sent.filter((x) => x.body?.sequence_id?.startsWith('approval-'))).toHaveLength(0);
  });
});

describe('run finished notifications', () => {
  it('a failed run says so, with the error', async () => {
    const s = await newSession({ project: 'alpha', mode: 'auto', model: 'bad-model' });
    const j = await send(s.id, 'hello');
    expect(await done(j.id)).toBe('failed');
    const fin = await published((b) => b.sequence_id === `job-${j.id}`);
    expect(fin.body).toMatchObject({ priority: 4, tags: ['x'], title: 'alpha · Cursor failed' });
    expect(fin.body.message).toContain('bad-model');
  });

  it('steering a running turn is not reported as a finish; the turn that replaces it is', async () => {
    const s = await newSession({ project: 'beta', mode: 'auto' });
    const j1 = await send(s.id, 'SLEEP');
    await waitFor(() => h.store.getJob(j1.id)?.status === 'running');
    const r = await h.call('POST', `/api/sessions/${s.id}/messages`, { body: { prompt: 'now do this', steer: true } });
    expect(r.status).toBe(202);
    expect(r.body.steered).toBe('interrupted');
    const j2 = r.body.job.id as string;
    expect(j2).not.toBe(j1.id);
    expect(await done(j1.id)).toBe('cancelled');
    expect(await done(j2)).toBe('completed');
    await published((b) => b.sequence_id === `job-${j2}`);
    expect(sent.some((x) => x.body?.sequence_id === `job-${j1.id}`)).toBe(false);
  });

  it('a delivery failure is retried once and never affects the run', async () => {
    failNext = 1;
    const s = await newSession({ project: 'alpha', mode: 'auto' });
    const j = await send(s.id, 'hello');
    expect(await done(j.id)).toBe('completed');
    await published((b) => b.sequence_id === `job-${j.id}`);
  });
});

describe('configuration', () => {
  it('rejects guessable topics and bad URLs, and is off without a topic', () => {
    const ok = { url: 'https://ntfy.sh', topic: TOPIC, actionBase: 'https://dev-workstation.tail2a63a8.ts.net' };
    expect(notifyConfigProblem(ok)).toBeNull();
    expect(notifyConfigProblem({ ...ok, topic: 'short' })).toMatch(/TOPIC/);
    expect(notifyConfigProblem({ ...ok, topic: 'has spaces and is long enough' })).toMatch(/TOPIC/);
    expect(notifyConfigProblem({ ...ok, url: 'ntfy.sh' })).toMatch(/NTFY_URL/);
    expect(notifyConfigProblem({ ...ok, actionBase: 'https://x/y' })).toMatch(/NOTIFY_BASE/);
    expect(loadConfig({} as NodeJS.ProcessEnv).ntfyTopic).toBe('');
    expect(loadConfig({} as NodeJS.ProcessEnv).notifyBase).toBe('https://dev-workstation.tail2a63a8.ts.net');
  });
});
