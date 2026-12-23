import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { makeHarness, type Harness } from './helpers.js';

let h: Harness;
beforeEach(async () => {
  h = await makeHarness({ teams: true });
  await h.bootstrap();
});
afterEach(async () => h.close());

const input = { project: 'alpha', prompt: 'Implement a parser', agy_model: 'gemini-3.8-flash-low', cursor_model: 'cursor-test', mode: 'edits' };

it('dictates through the team composer, including a chat that has not been created', async () => {
  vi.stubEnv('VOICE_ENABLED', '');
  try {
    expect((await h.call('POST', '/api/teams/draft/voice', { body: { action: 'start' }, headers: { 'x-csrf-token': '' } })).status).toBe(403);
    expect((await h.call('POST', '/api/teams/missing/voice', { body: { action: 'start' } })).status).toBe(404);
    expect((await h.call('POST', '/api/teams/draft/voice', { body: { action: 'start' } })).status).toBe(503);
    const r = (await h.call('POST', '/api/teams', { body: { ...input, chat: true } })).body.run;
    expect((await h.call('POST', `/api/teams/${r.id}/voice`, { body: { action: 'start' } })).status).toBe(503);
    await h.call('POST', `/api/teams/${r.id}/cancel`, { body: {} });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('protects team mutations with identity and CSRF', async () => {
  expect((await h.call('POST', '/api/teams', { body: input, headers: { 'x-csrf-token': '' } })).status).toBe(403);
  expect((await h.call('GET', '/api/teams/config', { login: null })).status).toBe(401);
});

it('returns AGY and Cursor configuration only', async () => {
  const r = await h.call('GET', '/api/teams/config');
  expect(r.status).toBe(200);
  expect(r.body.agents.map((a: any) => a.id)).toEqual(['antigravity', 'cursor']);
});

it('validates models and rejects removed executors before creating worktrees', async () => {
  expect((await h.call('POST', '/api/teams', { body: { ...input, cursor_model: 'invented' } })).status).toBe(400);
  expect((await h.call('POST', '/api/teams', { body: { ...input, executor: 'kiro' } })).status).toBe(400);
  expect((await h.call('POST', '/api/teams', { body: { ...input, max_passes: 20 } })).status).toBe(400);
  expect(h.teams!.list()).toHaveLength(0);
});

it('creates isolated team runs and exposes sessions and approvals', async () => {
  const created = await h.call('POST', '/api/teams', { body: input });
  expect(created.status).toBe(201);
  const r = created.body.run;
  expect(r.branch).toBeTruthy();
  expect(r.cwd).not.toBe(`${h.cfg.projectsRoot}/alpha`);
  const detail = await h.call('GET', `/api/teams/${r.id}`);
  expect(detail.status).toBe(200);
  expect(detail.body.members[0].agent).toBe('antigravity');
  const sid = detail.body.members[0].id;
  expect((await h.call('POST', `/api/sessions/${sid}/messages`, { body: { prompt: 'bypass workflow' } })).status).toBe(409);
  expect((await h.call('POST', `/api/sessions/${sid}/mode`, { body: { mode: 'auto' } })).status).toBe(409);
  expect((await h.call('POST', `/api/teams/${r.id}/cancel`, { body: {} })).body.run.status).toBe('cancelled');
  expect((await h.call('GET', '/api/teams')).body.runs).toHaveLength(1);
  expect((await h.call('GET', '/api/sessions')).body.sessions).toHaveLength(0);
});

it('accepts an image-only first message and serves only registered chat images', async () => {
  const image = { name: 'screen.png', mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYJkAAAAASUVORK5CYII=' };
  const created = await h.call('POST', '/api/teams', { body: { ...input, chat: true, prompt: '', attachments: [image] } });
  expect(created.status).toBe(201);
  const r = created.body.run;
  const chat = await h.call('GET', `/api/teams/${r.id}/chat`);
  expect(chat.status).toBe(200);
  const user = chat.body.messages.find((m: any) => m.role === 'user');
  expect(user.attachments[0].name).toBe('screen.png');
  const path = user.attachments[0].path;
  expect(h.store.jobFiles(r.active_job)).toHaveLength(1);
  expect((await h.call('GET', `/api/teams/${r.id}/image?path=${encodeURIComponent(path)}`)).headers['content-type']).toBe('image/png');
  expect((await h.call('GET', `/api/teams/${r.id}/image?path=../../.env`)).status).toBe(404);
  expect((await h.call('GET', `/api/teams/${r.id}/image?path=${encodeURIComponent(path)}`, { login: null })).status).toBe(401);
  await h.call('POST', `/api/teams/${r.id}/cancel`, { body: {} });
});

it('delivers an image with a follow-up or steering message', async () => {
  const created = await h.call('POST', '/api/teams', { body: { ...input, chat: true } });
  const r = created.body.run;
  const sent = await h.call('POST', `/api/teams/${r.id}/messages`, {
    body: { prompt: 'Use this reference', attachments: [{ name: 'reference.png', mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYJkAAAAASUVORK5CYII=' }] },
  });
  expect(sent.status).toBe(202);
  const chat = (await h.call('GET', `/api/teams/${r.id}/chat`)).body;
  expect(chat.messages.find((m: any) => m.role === 'user' && m.text === 'Use this reference').attachments[0].name).toBe('reference.png');
  expect((await h.call('POST', `/api/teams/${r.id}/messages`, { body: { prompt: '' } })).status).toBe(400);
  await h.call('POST', `/api/teams/${r.id}/cancel`, { body: {} });
});

it('advertises the running chat backend capability independently of static files', async () => {
  const r = await h.call('GET', '/health/features', { login: null });
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ teamChat: true, teamChatVersion: 1 });
});

it('reports the latest actual activity for each agent while a reply is pending', async () => {
  const r = (await h.call('POST', '/api/teams', { body: { ...input, chat: true } })).body.run;
  h.store.addEvent(r.active_session, r.active_job, 'tool', { id: 'activity-test', title: 'Reading chat_screen.dart', kind: 'read', status: 'running' });
  const team = (await h.call('GET', `/api/teams/${r.id}`)).body;
  expect(team.members[0].activity.data.title).toBe('Reading chat_screen.dart');
  expect(team.members[0].activity.ts).toBeTruthy();
  await h.call('POST', `/api/teams/${r.id}/cancel`, { body: {} });
});

it('protects usage and refuses exhausted AGY before creating a checkout or stopping work', async () => {
  await h.close();
  const get = vi.fn(async (fresh: boolean) => ({ usage: [], fresh, checkedAt: new Date().toISOString() }));
  const assertAgyAvailable = vi.fn(async () => {});
  h = await makeHarness({ teams: true, teamUsage: { get, assertAgyAvailable } as any });
  await h.bootstrap();
  expect((await h.call('GET', '/api/teams/usage', { login: null })).status).toBe(401);
  expect((await h.call('GET', '/api/teams/usage?fresh=1')).body.fresh).toBe(true);
  const created = await h.call('POST', '/api/teams', { body: { ...input, chat: true, worktree: false } });
  expect(created.status).toBe(201);
  const run = created.body.run;
  expect((await h.call('GET', `/api/teams/usage?team=${run.id}`)).status).toBe(200);
  expect((await h.call('GET', '/api/teams/usage?team=missing')).status).toBe(404);
  const { HttpError } = await import('../src/projects.js');
  assertAgyAvailable.mockImplementation(async () => {
    throw new HttpError(429, 'AGY quota exhausted');
  });
  expect((await h.call('POST', '/api/teams', { body: input })).status).toBe(429);
  expect(h.teams!.list()).toHaveLength(1);
  const users = h.store.eventsAfter(run.active_session, 0).filter((e) => e.type === 'user').length;
  expect((await h.call('POST', `/api/teams/${run.id}/messages`, { body: { prompt: 'latest instruction' } })).status).toBe(429);
  expect(h.store.eventsAfter(run.active_session, 0).filter((e) => e.type === 'user')).toHaveLength(users);
  await h.call('POST', `/api/teams/${run.id}/cancel`, { body: {} });
});

it('updates settings on existing teams with validated models, modes and CSRF', async () => {
  const r = (await h.call('POST', '/api/teams', { body: { ...input, chat: true } })).body.run;
  const path = '/api/teams/' + r.id + '/settings';
  expect((await h.call('POST', path, { body: { mode: 'auto' }, headers: { 'x-csrf-token': '' } })).status).toBe(403);
  for (const body of [{ mode: 'x' }, { agy_model: 'unknown' }, { executor: 'kiro' }]) {
    expect((await h.call('POST', path, { body })).status).toBe(400);
  }
  const updated = await h.call('POST', path, { body: { mode: 'ask', agy_model: 'gemini-3.8-pro', cwd: '/tmp' } });
  expect(updated.body.run).toMatchObject({ mode: 'ask', agy_model: 'gemini-3.8-pro', cwd: r.cwd });
  expect(h.store.getSession(r.active_session)?.mode).toBe('ask');
  await h.call('POST', '/api/teams/' + r.id + '/cancel', { body: {} });
});

it('offers AGY and Cursor individually and rejects Kiro and Codex everywhere', async () => {
  const agents = await h.call('GET', '/api/agents');
  expect(agents.body.agents.map((a: any) => a.id)).toEqual(['antigravity', 'cursor']);
  expect((await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: 'kiro' } })).status).toBe(400);
  expect((await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: 'codex' } })).status).toBe(400);
  expect((await h.call('POST', '/api/sessions', { body: { project: 'alpha', agent: 'antigravity', model: 'gemini-3.8-flash-low' } })).status).toBe(201);
  expect((await h.call('POST', '/api/sessions', { body: { project: 'beta', agent: 'cursor', model: 'cursor-test' } })).status).toBe(201);
  const created = await h.call('POST', '/api/teams', { body: input });
  expect(created.status, created.text).toBe(201);
  expect(created.body.run).toMatchObject({ executor: 'cursor', cursor_model: 'cursor-test' });
  expect((await h.call('POST', `/api/teams/${created.body.run.id}/review`, { body: {} })).status).toBe(404);
  expect((await h.call('POST', `/api/teams/${created.body.run.id}/handoff`, { body: { lead: 'codex' } })).status).toBe(404);
  await h.call('POST', '/api/teams/' + created.body.run.id + '/cancel', { body: {} });
});
