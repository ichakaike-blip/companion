import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { makeHarness, waitFor, type Harness } from './helpers.js';
import { parseAgy, parseCodex, parseCursor, parseKiro } from '../src/usage.js';
import { safeName } from '../src/uploads.js';
let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
  await h.bootstrap();
});
afterAll(async () => {
  await h?.close();
});
type S = { id: string };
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
const post = (sid: string, body: Record<string, unknown>) => h.call('POST', `/api/sessions/${sid}/messages`, { body });
const status = (jid: string) => h.store.getJob(jid)?.status;
const finished = (jid: string) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(status(jid))) && status(jid));
const text = (sid: string, jid: string) =>
  h.store
    .eventsAfter(sid, 0)
    .filter((e) => e.job_id === jid && e.type === 'assistant')
    .map((e) => JSON.parse(e.data).text)
    .join('');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9f00000000049454e44ae426082', 'hex');

describe('attachments', () => {
  it('saves a photo in the checkout (git-ignored), lists it under the message and hands it to the agent', async () => {
    const s = await newSession({ project: 'alpha' });
    const r = await post(s.id, { prompt: 'what is in this screenshot?', attachments: [{ name: '../../evil/Screen shot.png', mime: 'image/png', data: PNG.toString('base64') }] });
    expect(r.status, r.text).toBe(202);
    expect(await finished(r.body.job.id)).toBe('completed');
    expect(text(s.id, r.body.job.id)).toMatch(/^IMAGES:1:image\/png:\d+ echo: what is in this screenshot\?/);
    const job = h.store.getJob(r.body.job.id)!;
    const m = /- (\.companion-uploads\/[^ ]+\/Screen_shot\.png) \(image\/png image/.exec(job.prompt);
    expect(m, job.prompt).toBeTruthy();
    const alpha = join(h.cfg.projectsRoot, 'alpha');
    expect(readFileSync(join(alpha, m![1]!)).equals(PNG)).toBe(true);
    expect(readFileSync(join(alpha, '.git', 'info', 'exclude'), 'utf8')).toContain('/.companion-uploads/');
    const user = h.store.eventsAfter(s.id, 0).find((e) => e.job_id === r.body.job.id && e.type === 'user')!;
    expect(JSON.parse(user.data)).toMatchObject({ text: 'what is in this screenshot?', attachments: [{ name: 'Screen_shot.png', kind: 'image' }] });
    // Nothing was written outside the checkout.
    expect(existsSync('/etc/Screen_shot.png')).toBe(false);
    expect(readdirSync(join(alpha, '.companion-uploads')).length).toBeGreaterThan(0);
  });
  it('accepts a file with no text, and PDFs without a text layer say so', async () => {
    const s = await newSession({ project: 'alpha' });
    const pdf = Buffer.from('%PDF-1.4\nnot really a pdf\n%%EOF\n');
    const r = await post(s.id, { prompt: '', attachments: [{ name: 'spec.pdf', mime: 'application/pdf', data: pdf.toString('base64') }] });
    expect(r.status, r.text).toBe(202);
    await finished(r.body.job.id);
    const job = h.store.getJob(r.body.job.id)!;
    expect(job.prompt).toContain('Have a look at the attached file.');
    expect(job.prompt).toMatch(/spec\.pdf \(PDF; no text layer found/);
  });
  it('accepts MP3 and MP4 files and lists their saved paths for the agent', async () => {
    const s = await newSession({ project: 'alpha' });
    const mp3 = Buffer.from('ID3fake-mp3-bytes');
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]);
    const r = await post(s.id, { prompt: 'use these', attachments: [{ name: 'voice.mp3', mime: 'audio/mpeg', data: mp3.toString('base64') }, { name: 'clip.mp4', mime: 'video/mp4', data: mp4.toString('base64') }] });
    expect(r.status, r.text).toBe(202);
    await finished(r.body.job.id);
    const job = h.store.getJob(r.body.job.id)!;
    expect(job.prompt).toMatch(/voice\.mp3 \(audio\/mpeg file\)/);
    expect(job.prompt).toMatch(/clip\.mp4 \(video\/mp4 file\)/);
    const user = h.store.eventsAfter(s.id, 0).find((e) => e.job_id === r.body.job.id && e.type === 'user')!;
    expect(JSON.parse(user.data).attachments).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'voice.mp3', kind: 'audio' }),
      expect.objectContaining({ name: 'clip.mp4', kind: 'video' }),
    ]));
  });
  it('rejects executables, too many files, bad base64 and oversize messages', async () => {
    const s = await newSession({ project: 'alpha' });
    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3]).toString('base64');
    expect((await post(s.id, { prompt: 'x', attachments: [{ name: 'a.png', mime: 'image/png', data: elf }] })).status).toBe(415);
    expect((await post(s.id, { prompt: 'x', attachments: Array.from({ length: 7 }, () => ({ name: 'a.png', data: PNG.toString('base64') })) })).status).toBe(400);
    expect((await post(s.id, { prompt: 'x', attachments: [{ name: 'a', data: 'not base64!!' }] })).status).toBe(400);
    expect((await post(s.id, { prompt: 'x', attachments: 'nope' })).status).toBe(400);
    expect((await post(s.id, { prompt: '', attachments: [] })).status).toBe(400);
    expect(safeName('../../.env', 'f')).toBe('env');
    expect(safeName('', 'fallback')).toBe('fallback');
  });
});

describe('steering', () => {
  it('reports a rejected ACP steering request immediately instead of silently waiting',async()=>{
    const s=await newSession({project:'alpha',agent:'antigravity'});
    const j=(await post(s.id,{prompt:'SLEEP'})).body.job;
    await waitFor(()=>status(j.id)==='running'&&h.store.getSession(s.id)?.agent_session_id);
    await new Promise((r)=>setTimeout(r,300));
    const rejected=await post(s.id,{prompt:'REJECT_STEER',steer:true});
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toContain('not delivered');
    expect(h.store.eventsAfter(s.id,0).some(e=>e.type==='user'&&e.data.includes('REJECT_STEER'))).toBe(false);
    expect(status(j.id)).toBe('running');
    await h.call('POST',`/api/jobs/${j.id}/cancel`,{body:{}});await finished(j.id);
  });

  it('codex: a message sent while it works is added to the running turn', async () => {
    const s = await newSession({ project: 'beta', agent: 'codex' });
    const j = (await post(s.id, { prompt: 'SLEEP' })).body.job;
    await waitFor(() => status(j.id) === 'running' && h.store.getSession(s.id)?.agent_session_id);
    await new Promise((r) => setTimeout(r, 300));
    const r = await post(s.id, { prompt: 'use the other file', steer: true });
    expect(r.status, r.text).toBe(202);
    expect(r.body).toMatchObject({ steered: 'added', job: { id: j.id } });
    expect(await finished(j.id)).toBe('completed');
    expect(text(s.id, j.id)).toContain('steered: use the other file');
    expect(h.store.jobsForSession(s.id)).toHaveLength(1);
  });
  it('kiro: the running turn stops and the message runs next in the same conversation', async () => {
    const s = await newSession({ project: 'beta' });
    const j = (await post(s.id, { prompt: 'SLEEP' })).body.job;
    await waitFor(() => status(j.id) === 'running');
    await new Promise((r) => setTimeout(r, 300));
    const r = await post(s.id, { prompt: 'stop, do this instead', steer: true });
    expect(r.status, r.text).toBe(202);
    expect(r.body.steered).toBe('interrupted');
    expect(await finished(j.id)).toBe('cancelled');
    const j2 = r.body.job.id;
    expect(await finished(j2)).toBe('completed');
    // Resumed its own conversation, with a note that it was steered; the transcript shows only the message.
    expect(text(s.id, j2)).toContain('echo: [The owner interrupted');
    expect(h.store.getJob(j2)!.prompt).toMatch(/^\[The owner interrupted your previous turn/);
    const user = h.store.eventsAfter(s.id, 0).find((e) => e.job_id === j2 && e.type === 'user')!;
    expect(JSON.parse(user.data).text).toBe('stop, do this instead');
  });
  it('antigravity: the message goes to the running agent as another prompt, same job, no restart', async () => {
    const s = await newSession({ project: 'beta', agent: 'antigravity' });
    const j = (await post(s.id, { prompt: 'SLEEP' })).body.job;
    await waitFor(() => status(j.id) === 'running' && h.store.getSession(s.id)?.agent_session_id);
    await new Promise((r) => setTimeout(r, 300));
    const r = await post(s.id, { prompt: 'also do the tests', steer: true });
    expect(r.status, r.text).toBe(202);
    expect(r.body).toMatchObject({ steered: 'added', job: { id: j.id } });
    expect(await finished(j.id)).toBe('completed');
    expect(text(s.id, j.id)).toContain('steered: also do the tests');
    expect(text(s.id, j.id)).not.toContain('REPLAYED HISTORY');
    expect(h.store.jobsForSession(s.id)).toHaveLength(1);
  });
  it('antigravity: output that arrives after the turn ends, when a background command finishes, is kept', async () => {
    const s = await newSession({ project: 'beta', agent: 'antigravity' });
    const j = (await post(s.id, { prompt: 'BACKGROUND' })).body.job;
    expect(await finished(j.id)).toBe('completed');
    expect(text(s.id, j.id)).toContain('waiting. ');
    expect(text(s.id, j.id)).toContain('background done');
  });
  it('without steer, or with nothing running, messages queue as before', async () => {
    const s = await newSession({ project: 'beta' });
    const r = await post(s.id, { prompt: 'hello', steer: true });
    expect(r.body.steered).toBeUndefined();
    expect(await finished(r.body.job.id)).toBe('completed');
  });
});

describe('ask another agent', () => {
  it('Kiro and Antigravity turns get the tool; delegated sessions and Codex do not', async () => {
    const s = await newSession({ project: 'alpha' });
    const j = (await post(s.id, { prompt: 'MCP' })).body.job;
    await finished(j.id);
    const servers = JSON.parse(text(s.id, j.id).replace(/^.*MCP:/, ''));
    expect(servers).toEqual([{ name: 'companion', env: ['COMPANION_DELEGATE_URL', 'COMPANION_DELEGATE_JOB', 'COMPANION_DELEGATE_TOKEN', 'COMPANION_DELEGATE_AGENTS'] }]);
  });
  it('Kiro asks Cursor: approval for the hand-off, a new session in the same checkout, the reply comes back', async () => {
    const s = await newSession({ project: 'alpha' });
    const j = (await post(s.id, { prompt: 'DELEGATE cursor fix the pills' })).body.job;
    const a = await waitFor(() => h.store.pendingApprovals(s.id).find((x) => x.job_id === j.id));
    expect(a.kind).toBe('delegate');
    expect(a.risk).toBe('medium');
    await h.call('POST', `/api/approvals/${a.id}`, { body: { decision: 'approve' } });
    expect(await finished(j.id)).toBe('completed');
    const out = text(s.id, j.id);
    expect(out).toContain('TOOL:ok');
    expect(out).toContain('agent: cursor');
    expect(out).toContain('status: completed');
    expect(out).toContain('echo: fix the pills');
    const child = h.store.listSessions(50).find((x) => x.title === 'From Kiro: fix the pills')!;
    expect(child).toMatchObject({ agent: 'cursor', project: 'alpha', mode: 'ask' });
    expect(child.cwd).toBe(h.store.getSession(s.id)!.cwd);
    // The parent transcript links the child session.
    const link = h.store.eventsAfter(s.id, 0).find((e) => e.type === 'tool' && JSON.parse(e.data).delegate);
    expect(JSON.parse(link!.data).delegate).toEqual({ session_id: child.id, agent: 'cursor' });
  });
  it('in Approve for me the hand-off runs without asking, even with the parent writing the same checkout', async () => {
    const s = await newSession({ project: 'beta', mode: 'auto' });
    const j = (await post(s.id, { prompt: 'DELEGATE cursor write the docs' })).body.job;
    expect(await finished(j.id)).toBe('completed');
    expect(text(s.id, j.id)).toContain('status: completed');
    expect(h.store.pendingApprovals(s.id)).toHaveLength(0);
    const child = h.store.listSessions(50).find((x) => x.title === 'From Kiro: write the docs')!;
    expect(child.mode).toBe('auto');
  });
  it('the internal endpoint needs the running job token', async () => {
    const call = (headers: Record<string, string>) =>
      new Promise<number>((res) => {
        const r = request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/internal/delegate', headers: { 'content-type': 'application/json', ...headers } }, (x) => {
          x.resume();
          res(x.statusCode ?? 0);
        });
        r.end('{"agent":"cursor","prompt":"x"}');
      });
    expect(await call({})).toBe(401);
    expect(await call({ 'x-delegate-job': '00000000-0000-0000-0000-000000000000', 'x-delegate-token': 'a'.repeat(48) })).toBe(401);
    expect(await call({ 'x-delegate-job': 'x', 'x-delegate-token': 'y', 'tailscale-user-login': 'owner@example.com' })).toBe(403);
    expect(readdirSync(h.cfg.projectsRoot)).toContain('alpha');
  });
});

describe('usage parsing', () => {
  it('reads Kiro credits', () => {
    const u = parseKiro('Estimated Usage | resets on 2026-12-01 | KIRO POWER\nCredits (3774.40 of 10000 covered in plan), 37.7%\nOverages: Disabled\n');
    expect(u).toMatchObject({ ok: true, plan: 'KIRO POWER', note: 'Overages: disabled', meters: [{ usedPercent: 37.7, detail: '3,774.4 of 10,000 credits', resetsAt: '2026-12-01T00:00:00Z' }] });
    expect(parseKiro('something else').ok).toBe(false);
  });
  it('reads Antigravity groups as used percentages', () => {
    const u = parseAgy(
      JSON.stringify({
        command: {
          data: {
            groups: [
              { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.944, reset_time: '2026-11-28T15:20:28Z' }, { id: 'gemini-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.85, reset_time: '2026-11-21T20:20:28Z' }] },
              { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
            ],
          },
        },
      }),
    );
    expect(u.meters.map((m) => [m.label, m.usedPercent, m.resetsAt])).toEqual([
      ['Gemini Models, weekly', 5.6, '2026-11-28T15:20:28Z'],
      ['Gemini Models, 5-hour', 15, '2026-11-21T20:20:28Z'],
      ['Claude and GPT models, weekly', 0, null],
    ]);
  });
  it('reads Codex windows and says when the limit is reached', () => {
    const u = parseCodex({
      ordinaryUsageAllowed: false,
      rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1795303471 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1795501467 }, credits: { hasCredits: false, unlimited: false, balance: '0' }, planType: 'plus', rateLimitReachedType: 'rate_limit_reached' },
      rateLimitUpsell: { title: "You're out of Codex messages" },
    });
    expect(u).toMatchObject({ ok: true, plan: 'plus', note: "You're out of Codex messages" });
    expect(u.meters.map((m) => [m.label, m.usedPercent])).toEqual([
      ['Short window (5-hour)', 0],
      ['Weekly window (7-day)', 100],
    ]);
  });
  it('reads Cursor included usage and the plan name', () => {
    const u = parseCursor(
      { billingCycleEnd: '1798227622735', planUsage: { totalPercentUsed: 14.23076923076923, autoPercentUsed: 14.23076923076923 }, displayMessage: "You've used 14% of your included usage" },
      { planInfo: { planName: 'Plus' } },
    );
    expect(u).toMatchObject({ ok: true, plan: 'Plus', note: "You've used 14% of your included usage" });
    expect(u.meters.map((m) => [m.label, m.usedPercent, m.resetsAt])).toEqual([
      ['Included usage', 14.2, '2026-12-25T19:40:22.735Z'],
      ['Auto models', 14.2, '2026-12-25T19:40:22.735Z'],
    ]);
    expect(parseCursor({}).ok).toBe(false);
  });
});
