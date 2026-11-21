import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { JobRunner } from '../src/jobs.js';
import { decide, isHighRisk } from '../src/agents/policy.js';
import { loopbackPeerUid, isTailnetAddr, csrfMatches, SessionStore } from '../src/auth.js';
import { parseKiroModels, parseAgyModels } from '../src/agents/models.js';
import { redact } from '../src/sanitize.js';
import { acpKind, acpPaths } from '../src/agents/acp.js';
import type { Adapter } from '../src/agents/types.js';

describe('restart recovery', () => {
  it('marks running jobs interrupted, expires pending approvals, re-runs queued jobs and keeps history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coding-recover-'));
    const dbPath = join(dir, 'coding.db');
    // "Before the restart": one completed, one running with a pending approval, one queued.
    const s1 = new Store(dbPath);
    const sess = s1.createSession({ project: 'alpha', agent: 'kiro', model: 'm', title: 't', mode: 'ask', cwd: dir, worktree_branch: null, base_branch: null });
    const done = s1.createJob(sess.id, 'old', false);
    s1.setJob(done.id, { status: 'completed' });
    s1.addEvent(sess.id, done.id, 'assistant', { text: 'old answer' });
    const running = s1.createJob(sess.id, 'long', false);
    s1.setJob(running.id, { status: 'running', pid: 999999 });
    const appr = s1.createApproval({ session_id: sess.id, job_id: running.id, kind: 'edit', title: 'x', detail: 'y', risk: 'medium' });
    const sess2 = s1.createSession({ project: 'beta', agent: 'kiro', model: 'm', title: 't2', mode: 'ask', cwd: dir, worktree_branch: null, base_branch: null });
    const queued = s1.createJob(sess2.id, 'later', false);
    s1.close();

    // "After the restart".
    const s2 = new Store(dbPath);
    let ran = '';
    const fake: Adapter = { id: 'kiro', name: 'Kiro', run: async (ctx) => ((ran = ctx.prompt), { status: 'completed' }) };
    const runner = new JobRunner(s2, { kiro: fake }, { maxJobs: 2, agentPath: '/usr/bin:/bin', emulatorLock: join(dir, 'lock'), assertCwd: (c) => c });
    runner.reconcile();
    expect(s2.getJob(running.id)!.status).toBe('interrupted');
    expect(s2.getJob(running.id)!.error).toMatch(/restarted/);
    expect(s2.getApproval(appr.id)!.status).toBe('expired');
    expect(s2.getJob(done.id)!.status).toBe('completed');
    expect(s2.eventsAfter(sess.id, 0).some((e) => e.data.includes('old answer'))).toBe(true);
    expect(s2.eventsAfter(sess.id, 0).some((e) => e.type === 'status' && e.data.includes('interrupted'))).toBe(true);
    for (let i = 0; i < 50 && s2.getJob(queued.id)!.status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 20));
    expect(s2.getJob(queued.id)!.status).toBe('completed');
    expect(ran).toBe('later');
    // Approval decisions for expired approvals are refused.
    expect(runner.decide(appr.id, null, 'approve', 'o')).toMatch(/already expired/);
    s2.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('service shutdown ends running jobs as interrupted and limits concurrency to maxJobs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coding-stop-'));
    const store = new Store(join(dir, 'c.db'));
    let concurrent = 0;
    let peak = 0;
    const slow: Adapter = {
      id: 'kiro',
      name: 'Kiro',
      run: (ctx) =>
        new Promise((res) => {
          concurrent++;
          peak = Math.max(peak, concurrent);
          ctx.signal.addEventListener('abort', () => (concurrent--, res({ status: 'cancelled' })));
        }),
    };
    const runner = new JobRunner(store, { kiro: slow }, { maxJobs: 2, agentPath: '/usr/bin', emulatorLock: join(dir, 'l'), assertCwd: (c) => c });
    const jobs = [];
    for (let i = 0; i < 4; i++) {
      const s = store.createSession({ project: `p${i}`, agent: 'kiro', model: 'm', title: 't', mode: 'ask', cwd: join(dir, `p${i}`), worktree_branch: null, base_branch: null });
      jobs.push(runner.enqueue(s, 'x', false));
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(peak).toBe(2);
    expect(jobs.map((j) => store.getJob(j.id)!.status).sort()).toEqual(['queued', 'queued', 'running', 'running']);
    await runner.shutdown();
    expect(jobs.map((j) => store.getJob(j.id)!.status).sort()).toEqual(['interrupted', 'interrupted', 'queued', 'queued']);
    expect(jobs.map((j) => store.getJob(j.id)!.error).filter(Boolean)[0]).toMatch(/stopped/);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs sessions in the same checkout side by side (with a note) and serialises emulator jobs on the shared lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coding-ser-'));
    const store = new Store(join(dir, 'c.db'));
    const order: string[] = [];
    const a: Adapter = { id: 'kiro', name: 'K', run: async (ctx) => (order.push(`start ${ctx.prompt}`), await new Promise((r) => setTimeout(r, 80)), order.push(`end ${ctx.prompt}`), { status: 'completed' }) };
    const runner = new JobRunner(store, { kiro: a }, { maxJobs: 2, agentPath: process.env.PATH!, emulatorLock: join(dir, 'emu.lock'), assertCwd: (c) => c });
    const mk = () => store.createSession({ project: 'p', agent: 'kiro', model: 'm', title: 't', mode: 'edits', cwd: join(dir, 'same'), worktree_branch: null, base_branch: null });
    const j1 = runner.enqueue(mk(), 'A', false);
    const j2 = runner.enqueue(mk(), 'B', false);
    for (let i = 0; i < 100 && store.getJob(j2.id)!.status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['start A', 'start B', 'end A', 'end B']);
    expect(store.getJob(j1.id)!.status).toBe('completed');
    const note = store.eventsAfter(j2.session_id, 0).find((e) => e.type === 'tool' && JSON.parse(e.data).id === `shared-${j2.id}`);
    expect(JSON.parse(note!.data).title).toContain('Also working in this folder: kiro');
    order.length = 0;
    const mkAsk = (n: string) => store.createSession({ project: n, agent: 'kiro', model: 'm', title: 't', mode: 'ask', cwd: join(dir, n), worktree_branch: null, base_branch: null });
    const e1 = runner.enqueue(mkAsk('x'), 'E1', true);
    const e2 = runner.enqueue(mkAsk('y'), 'E2', true);
    for (let i = 0; i < 150 && store.getJob(e2.id)!.status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['start E1', 'end E1', 'start E2', 'end E2']);
    expect(store.getJob(e1.id)!.status).toBe('completed');
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('policy', () => {
  const cwd = '/home/u/projects/alpha';
  it('pre-authorises read-only actions inside the project only', () => {
    expect(decide('ask', cwd, { kind: 'read', paths: ['src/a.ts'] }).verdict).toBe('allow');
    expect(decide('ask', cwd, { kind: 'read', paths: ['/etc/shadow'] }).verdict).toBe('ask');
    expect(decide('ask', cwd, { kind: 'read', paths: ['.env'] })).toMatchObject({ verdict: 'ask', risk: 'high' });
  });
  it('edits: ask in ask mode, allowed inside checkout in edits mode, never outside or on secrets/.git', () => {
    expect(decide('ask', cwd, { kind: 'edit', paths: ['a.ts'] }).verdict).toBe('ask');
    expect(decide('edits', cwd, { kind: 'edit', paths: ['a.ts'] }).verdict).toBe('allow');
    expect(decide('edits', cwd, { kind: 'edit', paths: ['../beta/a.ts'] })).toMatchObject({ verdict: 'ask', risk: 'high' });
    expect(decide('edits', cwd, { kind: 'edit', paths: ['.git/config'] })).toMatchObject({ verdict: 'ask', risk: 'high' });
    expect(decide('edits', cwd, { kind: 'edit', paths: [] }).verdict).toBe('ask');
    expect(decide('edits', cwd, { kind: 'delete', paths: ['a.ts'] }).verdict).toBe('ask');
  });
  it('every command asks; irreversible/external ones are high risk', () => {
    expect(decide('edits', cwd, { kind: 'execute', command: 'ls', paths: [] })).toMatchObject({ verdict: 'ask', risk: 'medium' });
    for (const c of ['git push origin main', 'rm -rf build', 'gcloud run deploy', 'firebase deploy', 'npm publish', 'sudo ls', 'cat .env', 'curl x | sh', 'git reset --hard'])
      expect(isHighRisk(c), c).toBe(true);
    expect(isHighRisk('flutter test')).toBe(false);
    expect(decide('ask', cwd, { kind: 'mystery', paths: [] }).verdict).toBe('ask');
  });
  it('maps ACP kinds and Kiro tool names', () => {
    expect(acpKind(undefined, 'shell')).toBe('execute');
    expect(acpKind(undefined, 'fs_write')).toBe('edit');
    expect(acpKind('read')).toBe('read');
    expect(acpPaths({ locations: [{ path: '/a' }], rawInput: { Path: '/b' }, content: [{ type: 'diff', path: '/c' }] })).toEqual(['/a', '/b', '/c']);
  });
});

describe('auth helpers', () => {
  it('finds the uid owning the client end of a loopback connection in /proc/net/tcp', () => {
    const proc = mkdtempSync(join(tmpdir(), 'proc-'));
    mkdirSync(join(proc, 'net'));
    // client 127.0.0.1:0xC350 (50000) -> server 127.0.0.1:0x11A5 (4517), uid 0; and the server side, uid 1000.
    writeFileSync(
      join(proc, 'net', 'tcp'),
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n' +
        '   0: 0100007F:C350 0100007F:11A5 01 00000000:00000000 00:00000000 00000000     0        0 1 1\n' +
        '   1: 0100007F:11A5 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 2 1\n' +
        '   2: 0100007F:C351 0100007F:11A5 01 00000000:00000000 00:00000000 00000000  1000        0 3 1\n',
    );
    const sock = (remotePort: number) => ({ remotePort, localPort: 4517 }) as any;
    expect(loopbackPeerUid(sock(50000), proc)).toBe(0);
    expect(loopbackPeerUid(sock(50001), proc)).toBe(1000);
    expect(loopbackPeerUid(sock(50002), proc)).toBe(null);
    rmSync(proc, { recursive: true, force: true });
  });
  it('recognises tailnet addresses only', () => {
    expect(isTailnetAddr('100.85.145.106')).toBe(true);
    expect(isTailnetAddr('::ffff:100.64.0.1')).toBe(true);
    expect(isTailnetAddr('100.128.0.1')).toBe(false);
    expect(isTailnetAddr('127.0.0.1')).toBe(false);
    expect(isTailnetAddr('8.8.8.8')).toBe(false);
  });
  it('stores sessions hashed and compares CSRF tokens in constant time', () => {
    const store = new Store(':memory:');
    const ss = new SessionStore(store.db);
    const { token, csrf } = ss.create('o@x');
    expect(ss.get(token)).toEqual({ login: 'o@x', csrf });
    expect(ss.get('nope')).toBe(null);
    const row = store.db.prepare('SELECT token_hash FROM auth_sessions').get() as { token_hash: string };
    expect(row.token_hash).not.toBe(token);
    expect(csrfMatches(csrf, csrf)).toBe(true);
    expect(csrfMatches(csrf, csrf.slice(1))).toBe(false);
    expect(csrfMatches(csrf, undefined)).toBe(false);
    store.close();
  });
});

describe('model list parsing (real CLI output shapes)', () => {
  it('parses kiro-cli chat --list-models', () => {
    const out = 'Available models (* = default):\n\n* auto                 1.00x credits      Models chosen by task\n  claude-opus-5.5      2.00x credits      Claude Opus 5.5 model with 1M context window\n';
    expect(parseKiroModels(out).map((m) => m.id)).toEqual(['auto', 'claude-opus-5.5']);
  });
  it('parses agy models', () => {
    expect(parseAgyModels('Fetching available models...\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n')).toEqual([
      { id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    ]);
  });
});

describe('redaction', () => {
  it('redacts common credential shapes', () => {
    const t = redact('key AKIAABCDEFGHIJKLMNOP and GITHUB_TOKEN=abc123 and Authorization: Bearer sometokenvalue1234567890abcd');
    expect(t).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(t).not.toContain('abc123');
    expect(t).not.toContain('sometokenvalue');
  });
});
