import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { JobRunner } from '../src/jobs.js';
import { Teams } from '../src/teams.js';
import { sessionRuntime, teamProfiles, type TeamProfiles } from '../src/team-profile.js';
import type { Adapter, TurnContext, TurnResult } from '../src/agents/types.js';
import { Delegations } from '../src/delegate.js';
import type { ModelCatalog } from '../src/agents/models.js';

let root: string, cwd: string, store: Store, runner: JobRunner, teams: Teams;
let holdWorker = false;
let workerFailed = false;
let working: (ctx: TurnContext) => Promise<TurnResult>;
const fakeCatalog = {
  get: async (a: 'antigravity' | 'cursor') => ({
    available: true,
    models: [
      { id: `${a}-small`, name: 'Small' },
      { id: `${a}-large`, name: 'Large' },
    ],
    defaultModel: `${a}-large`,
    fetchedAt: Date.now(),
  }),
} as unknown as ModelCatalog;
const profile: TeamProfiles = {
  catalog: fakeCatalog,
  description: { agyDataDir: '/team/agy', agyGeminiDir: '/team/gemini' },
  runtime: () => ({}),
  get: (a) => fakeCatalog.get(a),
};
const sleep = () => new Promise((r) => setTimeout(r, 10));
async function waitFor(fn: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await sleep();
  }
  throw new Error('Timed out');
}
async function settle() {
  for (let i = 0; i < 200; i++) {
    await teams.tick();
    const r = teams.list()[0]!;
    if (r.status !== 'working') return r;
    await sleep();
  }
  throw new Error('Team did not settle');
}
function create(chat = false) {
  return teams.create(
    { project: 'alpha', title: 'Fix alpha', prompt: 'Fix parser', cwd, branch: null, base: null, mode: 'edits', agy_model: 'antigravity-small', cursor_model: 'cursor-small' },
    { chat },
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-team-'));
  cwd = join(root, 'repo');
  mkdirSync(cwd);
  const git = (...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(cwd, 'file.txt'), 'original');
  git('add', '.');
  git('commit', '-qm', 'initial');
  store = new Store(join(root, 'state.db'));
  holdWorker = false;
  workerFailed = false;
  working = async (c) => {
    c.text('Implemented and tested');
    return { status: 'completed' };
  };
  const adapter = (id: Adapter['id']): Adapter => ({
    id,
    name: id,
    run: async (c) => {
      if (id === 'antigravity') return working(c);
      if (workerFailed) return { status: 'failed', error: 'Worker failed' };
      if (holdWorker) await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve(), { once: true }));
      c.text('Worker done');
      return { status: 'completed' };
    },
  });
  runner = new JobRunner(
    store,
    { antigravity: adapter('antigravity'), cursor: adapter('cursor') },
    {
      maxJobs: 2,
      agentPath: process.env.PATH!,
      emulatorLock: join(root, 'lock'),
      assertCwd: (x) => x,
      actionAllowed: (s, k, command) => teams.actionAllowed(s, k, command),
      waitForAction: (s, k, command, signal) => teams.waitForAction(s, k, command, signal),
    },
  );
  teams = new Teams(store, runner, profile);
});

afterEach(async () => {
  teams.stop();
  await runner.shutdown();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe('team workflow (AGY + Cursor)', () => {
  it('completes a bounded AGY run cleanly without Codex', async () => {
    const r = create();
    expect((await settle()).status).toBe('completed');
    expect(teams.members(r.id).map((s) => [s.agent, s.model, s.role])).toEqual([['antigravity', 'antigravity-small', 'working']]);
  });

  it('marks failed AGY work as needs_attention', async () => {
    working = async () => ({ status: 'failed', error: 'Build failed' });
    const r = create();
    expect((await settle()).status).toBe('needs_attention');
    expect(teams.members(r.id)).toHaveLength(1);
  });

  it('marks failed Cursor worker as needs_attention', async () => {
    workerFailed = true;
    const d = new Delegations(store, () => runner, fakeCatalog, { baseUrl: 'http://localhost', nodePath: process.execPath, scriptPath: 'unused', teams });
    working = async (c) => {
      await d.start(c.jobId, { agent: 'cursor', prompt: 'work', wait_seconds: 5 });
      c.text('Done');
      return { status: 'completed' };
    };
    const r = create(true);
    const settled = await settle();
    expect(settled.status).toBe('needs_attention');
    expect(settled.detail).toContain('Cursor did not complete');
  });

  it('cancels and requires explicit resume', async () => {
    working = async (c) => {
      await new Promise<void>((r) => c.signal.addEventListener('abort', () => r(), { once: true }));
      return { status: 'cancelled' };
    };
    const r = create();
    await waitFor(() => store.getJob(teams.get(r.id).active_job!)?.status === 'running');
    teams.cancel(r.id);
    await waitFor(() => !store.jobsByStatus('running', 'queued').length);
    await teams.tick();
    expect(teams.get(r.id).status).toBe('cancelled');
    working = async (c) => {
      c.text('Resumed');
      return { status: 'completed' };
    };
    teams.resume(r.id);
    expect((await settle()).status).toBe('completed');
  });

  it('recovers interruption without automatically restarting work', async () => {
    working = async () => ({ status: 'cancelled' });
    const r = create();
    await waitFor(() => store.getJob(teams.get(r.id).active_job!)?.status === 'cancelled');
    store.setJob(teams.get(r.id).active_job!, { status: 'interrupted', error: 'Restarted' });
    const restored = new Teams(store, runner, profile);
    await restored.tick();
    expect(restored.get(r.id).status).toBe('interrupted');
    expect(restored.members(r.id)).toHaveLength(1);
  });

  it('pins Cursor worker model, enforces single concurrency, and blocks removed agents', async () => {
    working = async (c) => {
      await new Promise<void>((r) => c.signal.addEventListener('abort', () => r(), { once: true }));
      return { status: 'cancelled' };
    };
    const r = create();
    const job = teams.get(r.id).active_job!;
    const d = new Delegations(store, () => runner, fakeCatalog, { baseUrl: 'http://localhost', nodePath: process.execPath, scriptPath: 'unused', teams });
    await expect(d.start(job, { agent: 'codex', prompt: 'review', wait_seconds: 0 })).rejects.toThrow();
    await expect(d.start(job, { agent: 'kiro', prompt: 'work', wait_seconds: 0 })).rejects.toThrow();
    await expect(d.start(job, { agent: 'cursor', model: 'cursor-large', prompt: 'work', wait_seconds: 0 })).rejects.toThrow('selected');
    holdWorker = true;
    await d.start(job, { agent: 'cursor', prompt: 'work 1', wait_seconds: 0 });
    await expect(d.start(job, { agent: 'cursor', prompt: 'overflow', wait_seconds: 0 })).rejects.toThrow('concurrency limit');
    expect(teams.members(r.id).find((s) => s.role === 'cursor')!.model).toBe('cursor-small');
    teams.cancel(r.id);
  });

  it('reports when AGY is waiting for another session in the same checkout', async () => {
    teams.stop();
    await runner.shutdown();
    const hold = async (c: TurnContext) => {
      await new Promise<void>((r) => c.signal.addEventListener('abort', () => r(), { once: true }));
      return { status: 'cancelled' as const };
    };
    const adapter = (id: Adapter['id']): Adapter => ({ id, name: id, run: async (c) => (id === 'cursor' ? hold(c) : working(c)) });
    runner = new JobRunner(
      store,
      { antigravity: adapter('antigravity'), cursor: adapter('cursor') },
      {
        maxJobs: 2,
        agentPath: process.env.PATH!,
        emulatorLock: join(root, 'lock'),
        assertCwd: (x) => x,
        canStart: (s, running) => teams.canStart(s, running, 2),
        actionAllowed: (s, k, command) => teams.actionAllowed(s, k, command),
        waitForAction: (s, k, command, signal) => teams.waitForAction(s, k, command, signal),
      },
    );
    teams = new Teams(store, runner, profile);
    const outsider = store.createSession({ project: 'alpha', title: 'other', agent: 'cursor', model: 'x', mode: 'edits', cwd, worktree_branch: null, base_branch: null });
    runner.enqueue(outsider, 'hold', false);
    await waitFor(() => store.jobsForSession(outsider.id)[0]?.status === 'running');
    const r = create(true);
    await teams.tick();
    expect(store.getJob(teams.get(r.id).active_job!)?.status).toBe('queued');
    expect(teams.get(r.id).detail).toBe('AGY is waiting for the Cursor session in this checkout to finish');
    runner.cancel(store.jobsForSession(outsider.id)[0]!.id);
  });

  it('reserves a worker slot and blocks unrelated checkout writers', async () => {
    working = async (c) => {
      await new Promise<void>((r) => c.signal.addEventListener('abort', () => r(), { once: true }));
      return { status: 'cancelled' };
    };
    const r = create();
    const coordinator = store.getSession(teams.get(r.id).active_session!)!;
    const outsider = store.createSession({ project: 'alpha', title: 'other', agent: 'cursor', model: 'x', mode: 'edits', cwd, worktree_branch: null, base_branch: null });
    expect(teams.canStart(outsider, [], 2)).toBe(false);
    const individual = { ...outsider, cwd: '/another' };
    expect(teams.canStart(coordinator, [individual], 2)).toBe(true);
    expect(teams.canStart(individual, [coordinator, coordinator, coordinator, coordinator, coordinator, coordinator], 6)).toBe(true);
    expect(teams.canStart(individual, Array(4).fill(individual), 6)).toBe(false);
    expect(teams.canStart(coordinator, Array(4).fill(individual), 6)).toBe(true);
    expect(teams.canStart(coordinator, Array(5).fill(coordinator), 6)).toBe(false);
    const child = store.createSession({ project: 'alpha', title: 'worker', agent: 'cursor', model: 'cursor-small', mode: 'edits', cwd, worktree_branch: null, base_branch: null });
    teams.attach(r.id, child.id, 'cursor');
    expect(teams.canStart(child, [coordinator], 2)).toBe(true);
    expect(teams.canStart(child, Array(6).fill(coordinator), 6)).toBe(false);
    teams.cancel(r.id);
  });

  it('uses the shared AGY profile for both individual and Team AGY sessions', () => {
    const p = teamProfiles('/bin', root, {});
    expect(p.runtime('antigravity').args).toContain(join(root, 'team-gemini'));
    expect(p.runtime('cursor')).toEqual({});
    expect(sessionRuntime({ id: 'solo', agent: 'antigravity' }, p)?.args).toContain(join(root, 'team-gemini'));
    expect(sessionRuntime({ id: 'solo', agent: 'cursor' }, p)).toBeUndefined();
    expect(sessionRuntime({ id: 'member', agent: 'antigravity' }, p)?.args).toContain(join(root, 'team-gemini'));
  });

  it('continues the same AGY session for follow-up chat messages', async () => {
    const r = create(true);
    expect((await settle()).status).toBe('ready');
    const sid = teams.get(r.id).active_session;
    await teams.message(r.id, 'Use a blue header', 'Use a blue header', []);
    expect((await settle()).status).toBe('ready');
    expect(teams.get(r.id).active_session).toBe(sid);
    expect(teams.members(r.id)).toHaveLength(1);
    expect(teams.chat(r.id).messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['Fix parser', 'Use a blue header']);
  });

  it('interrupts an active coordinator and follows the latest message', async () => {
    working = async (c) => {
      if (c.prompt.includes('Latest owner message')) {
        c.text('Following your change');
        return { status: 'completed' };
      }
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 'cancelled' };
    };
    const r = create(true);
    await waitFor(() => runner.isRunning(teams.get(r.id).active_job!));
    const result = await teams.message(r.id, 'Latest owner message: change direction', 'change direction', []);
    expect(result.steered).toBe('interrupted');
    expect((await settle()).status).toBe('ready');
    expect(teams.chat(r.id).messages.some((m) => m.text.includes('Following your change'))).toBe(true);
  });

  it('adds steering and images to a running AGY turn when supported', async () => {
    let receivedImages: unknown[] = [];
    working = async (c) =>
      new Promise<TurnResult>((resolve) => {
        c.setSteer?.(async (_text, images) => {
          receivedImages = images;
          c.text('Using your latest reference');
          resolve({ status: 'completed' });
          return true;
        });
      });
    const r = create(true);
    await waitFor(() => runner.isRunning(teams.get(r.id).active_job!));
    const abs = join(cwd, 'reference.png');
    writeFileSync(abs, 'test');
    const result = await teams.message(r.id, 'Use this', 'Use this', [{ name: 'reference.png', kind: 'image', mime: 'image/png', path: 'reference.png', abs }]);
    expect(result.steered).toBe('added');
    expect(receivedImages).toEqual([{ mime: 'image/png', abs }]);
    expect((await settle()).status).toBe('ready');
  });

  it('stops an obsolete Cursor worker before following new steering', async () => {
    holdWorker = true;
    working = async (c) => {
      if (c.prompt.includes('Change direction')) {
        c.text('Changed direction');
        return { status: 'completed' };
      }
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 'cancelled' };
    };
    const r = create(true);
    const parent = teams.get(r.id).active_job!;
    const d = new Delegations(store, () => runner, fakeCatalog, { baseUrl: 'http://localhost', nodePath: process.execPath, scriptPath: 'unused', teams });
    await d.start(parent, { agent: 'cursor', prompt: 'Old instruction', wait_seconds: 0 });
    const child = teams.members(r.id).find((s) => s.agent === 'cursor')!;
    const job = store.jobsForSession(child.id)[0]!;
    await teams.message(r.id, 'Change direction', 'Change direction', []);
    expect(store.getJob(job.id)!.status).toBe('cancelled');
    expect((await settle()).status).toBe('ready');
  });

  it('steering cancels an obsolete approval instead of leaving AGY blocked on it', async () => {
    working = async (c) => {
      if (c.prompt.includes('Skip that command')) {
        c.text('Skipped it');
        return { status: 'completed' };
      }
      await c.authorize({ kind: 'execute', command: 'echo old', paths: [cwd], title: 'Old command', detail: 'Old command' });
      return { status: 'completed' };
    };
    const r = create(true);
    await waitFor(() => store.pendingApprovals().length === 1);
    const approval = store.pendingApprovals()[0]!;
    await teams.message(r.id, 'Skip that command', 'Skip that command', []);
    expect((await settle()).status).toBe('ready');
    expect(store.getApproval(approval.id)!.status).toBe('expired');
  });

  it('allows a read-only git status and waits for shared writes instead of rejecting the coordinator', async () => {
    holdWorker = true;
    let attempt!: () => void;
    let approved = false;
    working = async (c) => {
      await new Promise<void>((resolve) => {
        attempt = resolve;
      });
      approved = await c.authorize({ kind: 'edit', command: null, paths: [join(cwd, 'file.txt')], title: 'Update shared file', detail: 'Update shared file' });
      c.text('Ready');
      return { status: 'completed' };
    };
    const r = create(true);
    const parent = teams.get(r.id).active_job!;
    const coordinator = store.getSession(teams.get(r.id).active_session!)!;
    const d = new Delegations(store, () => runner, fakeCatalog, { baseUrl: 'http://localhost', nodePath: process.execPath, scriptPath: 'unused', teams });
    await d.start(parent, { agent: 'cursor', prompt: 'Worker', wait_seconds: 0 });
    const worker = teams.members(r.id).find((s) => s.agent === 'cursor')!;
    const job = store.jobsForSession(worker.id)[0]!;
    expect(teams.actionAllowed(coordinator, 'execute', 'git status')).toBe(true);
    expect(teams.actionAllowed(coordinator, 'execute', 'git status; rm -rf x')).toBe(false);
    attempt();
    await waitFor(() => store.eventsAfter(coordinator.id, 0).some((e) => e.type === 'tool' && JSON.parse(e.data).status === 'waiting'));
    expect(store.getJob(parent)!.status).toBe('running');
    runner.cancel(job.id);
    await waitFor(() => store.getJob(parent)!.status === 'completed');
    expect(approved).toBe(true);
    expect(store.eventsAfter(coordinator.id, 0).some((e) => e.type === 'tool' && JSON.parse(e.data).status === 'denied')).toBe(false);
  });

  it('updates the current coordinator and changes models for the next job without losing history', async () => {
    const r = create(true);
    await settle();
    await teams.configure(r.id, { mode: 'ask', agy_model: 'antigravity-large', cursor_model: 'cursor-large' }, 'owner');
    expect(store.getSession(r.active_session!)?.mode).toBe('ask');
    await teams.message(r.id, 'Continue', 'Continue', []);
    expect((await settle()).cursor_model).toBe('cursor-large');
    expect(teams.members(r.id).map((s) => s.model)).toEqual(['antigravity-large']);
    expect(teams.chat(r.id).messages.filter((m) => m.role === 'user')).toHaveLength(2);
  });

  it('answers update? locally without disturbing a pending approval or the owner task', async () => {
    working = async (c) => {
      await c.authorize({ kind: 'execute', command: 'echo test', paths: [cwd], title: 'Run tests', detail: 'Run tests' });
      return { status: 'completed' };
    };
    const r = create(true);
    await waitFor(() => store.pendingApprovals().length === 1);
    const result = await teams.message(r.id, 'update?', 'update?', []);
    expect(result.steered).toBeNull();
    expect(teams.get(r.id)).toMatchObject({ prompt: r.prompt, active_job: r.active_job, pass: 1 });
    expect(store.pendingApprovals()).toHaveLength(1);
    expect(teams.chat(r.id).messages.at(-1)?.text).toContain('Waiting for approval');
    expect(teams.statusQuestion(r.id, 'update the dashboard')).toBeNull();
    teams.cancel(r.id);
  });
});
