import { randomUUID } from 'node:crypto';
import type { Store, SessionRow, PermissionMode, JobRow } from './db.js';
import type { JobRunner, AttachedFile } from './jobs.js';
import type { TeamProfiles } from './team-profile.js';
import { HttpError } from './projects.js';
import { clip } from './sanitize.js';

export type Executor = 'cursor';

export interface TeamRun {
  executor: Executor;
  cursor_model: string;
  id: string;
  project: string;
  title: string;
  prompt: string;
  cwd: string;
  branch: string | null;
  base: string | null;
  mode: PermissionMode;
  agy_model: string;
  status: string;
  stage: string;
  pass: number;
  max_passes: number;
  active_session: string | null;
  active_job: string | null;
  detail: string;
  created_at: string;
  updated_at: string;
}

const ACTIVE = ['working'];
const LIVE = ['queued', 'running'];
export const INDIVIDUAL_SLOTS = 4;

function normalizeRun(row: any): TeamRun {
  return {
    id: row.id,
    project: row.project,
    title: row.title,
    prompt: row.prompt,
    cwd: row.cwd,
    branch: row.branch ?? null,
    base: row.base ?? null,
    mode: row.mode,
    agy_model: row.agy_model,
    executor: 'cursor',
    cursor_model: row.cursor_model ?? '',
    status: row.status,
    stage: row.stage,
    pass: row.pass,
    max_passes: row.max_passes,
    active_session: row.active_session ?? null,
    active_job: row.active_job ?? null,
    detail: row.detail ?? '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class Teams {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private messaging = new Set<string>();
  constructor(
    private store: Store,
    private runner: JobRunner,
    readonly profiles: TeamProfiles,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS team_runs (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
        branch TEXT, base TEXT, mode TEXT NOT NULL, agy_model TEXT NOT NULL, kiro_model TEXT NOT NULL DEFAULT '', codex_model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, stage TEXT NOT NULL, pass INTEGER NOT NULL, max_passes INTEGER NOT NULL,
        active_session TEXT, active_job TEXT, detail TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_members (session_id TEXT PRIMARY KEY REFERENCES sessions(id), team_id TEXT NOT NULL REFERENCES team_runs(id), role TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_conversations (team_id TEXT PRIMARY KEY REFERENCES team_runs(id), coordinator_id TEXT);
      CREATE TABLE IF NOT EXISTS team_uploads (team_id TEXT NOT NULL REFERENCES team_runs(id), path TEXT NOT NULL, mime TEXT NOT NULL, PRIMARY KEY(team_id,path));
      CREATE TABLE IF NOT EXISTS team_superseded (job_id TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS team_members_run ON team_members(team_id);
    `);
    const columns = store.db.prepare('PRAGMA table_info(team_runs)').all().map((c: any) => c.name);
    if (!columns.includes('executor')) store.db.exec("ALTER TABLE team_runs ADD COLUMN executor TEXT NOT NULL DEFAULT 'cursor'");
    if (!columns.includes('cursor_model')) store.db.exec("ALTER TABLE team_runs ADD COLUMN cursor_model TEXT NOT NULL DEFAULT ''");
  }

  individualSessions(): SessionRow[] {
    return this.store.db
      .prepare('SELECT s.* FROM sessions s LEFT JOIN team_members m ON s.id=m.session_id WHERE m.session_id IS NULL ORDER BY s.updated_at DESC LIMIT 100')
      .all() as unknown as SessionRow[];
  }
  list(): TeamRun[] {
    return (this.store.db.prepare('SELECT * FROM team_runs ORDER BY updated_at DESC LIMIT 100').all() as any[]).map(normalizeRun);
  }
  get(id: string): TeamRun {
    const r = this.store.db.prepare('SELECT * FROM team_runs WHERE id=?').get(id);
    if (!r) throw new HttpError(404, 'unknown team run');
    return normalizeRun(r);
  }
  forSession(id: string): TeamRun | undefined {
    const r = this.store.db.prepare('SELECT t.* FROM team_runs t JOIN team_members m ON t.id=m.team_id WHERE m.session_id=?').get(id);
    return r ? normalizeRun(r) : undefined;
  }
  members(id: string): Array<SessionRow & { role: string }> {
    return this.store.db
      .prepare('SELECT s.*,m.role FROM sessions s JOIN team_members m ON s.id=m.session_id WHERE m.team_id=? ORDER BY s.created_at')
      .all(id) as unknown as Array<SessionRow & { role: string }>;
  }
  attach(team: string, session: string, role: string) {
    this.store.db.prepare('INSERT INTO team_members VALUES (?,?,?)').run(session, team, role);
  }
  view(id: string) {
    const run = this.get(id);
    const members = this.members(id).map((s) => {
      const jobs = this.store.jobsForSession(s.id);
      const latest = jobs.at(-1);
      const event = latest
        ? (this.store.db
            .prepare("SELECT seq,type,ts,data FROM events WHERE session_id=? AND job_id=? AND type IN ('assistant','tool','error') ORDER BY seq DESC LIMIT 1")
            .get(s.id, latest.id) as { seq: number; type: string; ts: string; data: string } | undefined)
        : undefined;
      return { ...s, jobs, approvals: this.store.pendingApprovals(s.id).map((a) => this.runner.view(a)), activity: event ? { ...event, data: JSON.parse(event.data) } : null };
    });
    return { run, members };
  }
  private patch(id: string, p: Partial<TeamRun>) {
    const keys = Object.keys(p) as Array<keyof TeamRun>;
    this.store.db
      .prepare(`UPDATE team_runs SET ${keys.map((k) => `${k}=?`).join(',')},updated_at=? WHERE id=?`)
      .run(...keys.map((k) => p[k] ?? null), new Date().toISOString(), id);
  }
  async available() {
    const agents = await Promise.all(
      (['antigravity', 'cursor'] as const).map(async (id) => ({
        id,
        ...(await this.profiles.get(id)),
      })),
    );
    return { agents, profiles: this.profiles.description };
  }
  async validateModels(models: { agy_model: unknown; cursor_model: unknown; executor?: unknown }) {
    if (models.executor !== undefined && models.executor !== 'cursor') throw new HttpError(400, 'Cursor is the only supported executor');
    for (const [agent, key] of [
      ['antigravity', 'agy_model'],
      ['cursor', 'cursor_model'],
    ] as const) {
      const cat = await this.profiles.get(agent);
      if (!cat.available) throw new HttpError(503, `Team ${agent} unavailable: ${cat.reason ?? 'check account configuration'}`);
      if (typeof models[key] !== 'string' || !cat.models.some((m) => m.id === models[key])) throw new HttpError(400, `Choose an available ${agent} model`);
    }
  }
  create(
    input: Pick<TeamRun, 'project' | 'title' | 'prompt' | 'cwd' | 'branch' | 'base' | 'mode' | 'agy_model' | 'cursor_model'> & { max_passes?: number },
    options: { chat?: boolean; files?: AttachedFile[]; shown?: string } = {},
  ): TeamRun {
    if (this.list().some((r) => ACTIVE.includes(r.status) && r.cwd === input.cwd)) throw new HttpError(409, 'A team is already working in this checkout');
    const id = randomUUID();
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `INSERT INTO team_runs (id,project,title,prompt,cwd,branch,base,mode,agy_model,kiro_model,codex_model,executor,cursor_model,status,stage,pass,max_passes,detail,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'','','cursor',?,'working','working',1,?,'Starting AGY coordinator',?,?)`,
      )
      .run(id, input.project, input.title, input.prompt, input.cwd, input.branch, input.base, input.mode, input.agy_model, input.cursor_model, input.max_passes ?? 1, now, now);
    if (options.chat) this.store.db.prepare('INSERT INTO team_conversations (team_id) VALUES (?)').run(id);
    this.registerUploads(id, options.files ?? []);
    this.launch(this.get(id), this.coordinatorPrompt(this.get(id)), { files: options.files, shown: options.shown ?? input.prompt });
    return this.get(id);
  }
  private coordinatorPrompt(r: TeamRun, context = '') {
    return (
      `You coordinate Companion Team run ${r.id}.\nUser task:\n${r.prompt}\n\n` +
      `For frontend/UI work, discover and read the installed UI skills (look for .kiro/skills, .agents/skills and .gemini/skills; in Companion start with .kiro/skills/emil-design-eng/SKILL.md and .kiro/skills/ui-review/SKILL.md) and implement it yourself. Delegate other implementation to cursor using companion/ask_agent, omit the model argument to inherit the selected worker model. Give bounded tasks, file references and acceptance criteria. Use one Cursor worker at a time. Wait for all workers before writing or testing. Children do not see your conversation. Prefer short handoffs, not transcript copies. Run appropriate tests, report commands/results and changed files. Do not change accounts, credentials or provider settings.\n` +
      (this.conversation(r.id)
        ? 'This is an ongoing chat with the owner. Answer questions and ask for clarification naturally. Follow new steering messages immediately and cancel or revise delegated work as needed. Do not start implementation for a conversational question.\n'
        : '') +
      (context ? `\nPrevious context:\n${context}\n` : '')
    );
  }
  private reply(job: string) {
    const rows = this.store.db.prepare("SELECT data FROM events WHERE job_id=? AND type='assistant' ORDER BY seq DESC LIMIT 1000").all(job) as Array<{ data: string }>;
    return rows
      .reverse()
      .map((e) => JSON.parse(e.data).text ?? '')
      .join('')
      .slice(-16000);
  }
  async configure(id: string, updates: Partial<Pick<TeamRun, 'mode' | 'max_passes' | 'agy_model' | 'cursor_model'>> & { executor?: unknown }, by: string) {
    const before = this.get(id);
    if (updates.executor !== undefined && updates.executor !== 'cursor') throw new HttpError(400, 'Cursor is the only supported executor');
    if (updates.max_passes !== undefined && (!Number.isInteger(updates.max_passes) || updates.max_passes < 1 || updates.max_passes > 5))
      throw new HttpError(400, 'Choose 1 to 5 rounds');
    const clean: Partial<TeamRun> = {};
    if (updates.mode !== undefined) clean.mode = updates.mode;
    if (updates.max_passes !== undefined) clean.max_passes = updates.max_passes;
    for (const [agent, key] of [
      ['antigravity', 'agy_model'],
      ['cursor', 'cursor_model'],
    ] as const) {
      if (updates[key] === undefined || updates[key] === before[key]) continue;
      const cat = await this.profiles.get(agent);
      if (!cat.available || !cat.models.some((m) => m.id === updates[key])) throw new HttpError(400, 'Choose an available ' + agent + ' model');
      clean[key] = updates[key];
    }
    if (this.messaging.has(id)) throw new HttpError(409, 'Message delivery in progress. Retry in a moment.');
    const cursorBusy = this.members(id).some((s) => s.agent === 'cursor' && this.store.jobsForSession(s.id).some((j) => LIVE.includes(j.status)));
    if (clean.mode && clean.mode !== before.mode && cursorBusy)
      throw new HttpError(409, 'Finish the current Cursor turn before changing permissions.');
    if (Object.keys(clean).length) this.patch(id, clean);
    const coordinator = this.conversation(id)?.coordinator_id;
    for (const s of this.members(id)) {
      if (clean.mode && (s.id === coordinator || this.store.jobsForSession(s.id).some((j) => LIVE.includes(j.status)))) this.runner.setMode(s.id, clean.mode, by);
    }
    return this.get(id);
  }

  private launch(r: TeamRun, prompt: string, options: { files?: AttachedFile[]; shown?: string } = {}) {
    const conversation = this.conversation(r.id);
    // Commit the job and its stage pointer together before any agent process starts.
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const candidate = conversation?.coordinator_id ? this.store.getSession(conversation.coordinator_id) : undefined;
      const existing = candidate?.agent === 'antigravity' ? candidate : undefined;
      if (existing && existing.model !== r.agy_model) {
        this.store.updateSession(existing.id, { model: r.agy_model });
        existing.model = r.agy_model;
      }
      const s =
        existing ??
        this.store.createSession({
          project: r.project,
          agent: 'antigravity',
          model: r.agy_model,
          title: clip(`${r.title} · working`, 120),
          mode: r.mode,
          cwd: r.cwd,
          worktree_branch: r.branch,
          base_branch: r.base,
        });
      if (!existing) this.attach(r.id, s.id, 'working');
      if (conversation) this.store.db.prepare('UPDATE team_conversations SET coordinator_id=? WHERE team_id=?').run(s.id, r.id);
      const j = this.runner.enqueue(s, prompt, false, { defer: true, files: options.files, shown: options.shown ?? (conversation ? '' : prompt) });
      this.patch(r.id, { status: 'working', stage: 'working', active_session: s.id, active_job: j.id, detail: 'AGY working' });
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.runner.pump();
  }

  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 500);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }
  private liveJobs(r: TeamRun): JobRow[] {
    return this.members(r.id)
      .flatMap((s) => this.store.jobsForSession(s.id))
      .filter((j) => LIVE.includes(j.status));
  }
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const r of this.list().filter((r) => ACTIVE.includes(r.status) && !this.messaging.has(r.id))) {
        try {
          this.advance(r);
        } catch (e) {
          const detail = clip(String((e as Error).message), 500);
          this.patch(r.id, { status: 'needs_attention', detail });
          this.notice(r, 'Team paused. ' + detail);
        }
        if (!ACTIVE.includes(this.get(r.id).status)) this.runner.pump();
      }
    } finally {
      this.ticking = false;
    }
  }

  private advance(r: TeamRun) {
    const j = r.active_job ? this.store.getJob(r.active_job) : undefined;
    if (!j) {
      this.patch(r.id, { status: 'needs_attention', detail: 'No active job recorded; resume to continue.' });
      return;
    }
    if (LIVE.includes(j.status)) {
      if (j.status === 'queued') {
        const detail = this.queuedDetail(r);
        if (r.detail !== detail) this.patch(r.id, { detail });
      } else if (/waiting|queued/.test(r.detail)) {
        this.patch(r.id, { detail: 'AGY working' });
      }
      return;
    }
    if (j.status !== 'completed') {
      for (const child of this.liveJobs(r)) this.runner.cancel(child.id);
      this.patch(r.id, {
        status: j.status === 'interrupted' ? 'interrupted' : j.status === 'cancelled' ? 'cancelled' : 'needs_attention',
        detail: j.error ?? `Stage ${j.status}`,
      });
      return;
    }
    if (this.liveJobs(r).length) return;
    const failed = this.members(r.id)
      .filter((s) => s.role === 'cursor' && this.store.delegation(s.id)?.parent_job_id === j.id)
      .some((s) =>
        this.store
          .jobsForSession(s.id)
          .some((job) => job.status !== 'completed' && !this.store.db.prepare('SELECT 1 FROM team_superseded WHERE job_id=?').get(job.id)),
      );
    if (failed) {
      this.patch(r.id, { status: 'needs_attention', detail: 'Cursor did not complete. Inspect its session, then resume.' });
      return;
    }
    if (this.conversation(r.id)) {
      this.patch(r.id, { status: 'ready', detail: 'Ready for your message' });
      return;
    }
    this.patch(r.id, { status: 'completed', detail: 'AGY finished.' });
  }

  cancel(id: string) {
    const r = this.get(id);
    if (r.status === 'completed' || r.status === 'cancelled') throw new HttpError(409, 'Team run is already finished');
    this.patch(id, { status: 'cancelled', detail: 'Stopped by owner' });
    for (const j of this.liveJobs(r)) this.runner.cancel(j.id);
    return this.get(id);
  }
  resume(id: string) {
    const r = this.get(id);
    if (!['interrupted', 'needs_attention', 'cancelled'].includes(r.status)) throw new HttpError(409, 'Only stopped or interrupted runs can resume');
    if (this.liveJobs(r).length) throw new HttpError(409, 'Wait for previous agents to stop');
    if (this.list().some((x) => x.id !== id && ACTIVE.includes(x.status) && x.cwd === r.cwd)) throw new HttpError(409, 'Another team is using this checkout');
    this.patch(id, { pass: r.pass + 1, max_passes: Math.max(r.max_passes, r.pass + 1) });
    const next = this.get(id);
    this.launch(next, this.coordinatorPrompt(next, r.active_job ? this.reply(r.active_job) : r.detail));
    return this.get(id);
  }
  isChat(id: string) {
    return !!this.conversation(id);
  }
  private conversation(id: string) {
    return this.store.db.prepare('SELECT coordinator_id FROM team_conversations WHERE team_id=?').get(id) as { coordinator_id: string | null } | undefined;
  }
  private notice(r: TeamRun, text: string) {
    const sid = this.conversation(r.id)?.coordinator_id;
    if (sid) this.store.addEvent(sid, null, 'team_notice', { text });
  }
  registerUploads(id: string, files: AttachedFile[]) {
    for (const f of files) this.store.db.prepare('INSERT OR IGNORE INTO team_uploads VALUES (?,?,?)').run(id, f.path, f.mime);
  }
  uploadedImage(id: string, path: string): string | undefined {
    const f = this.store.db.prepare('SELECT mime FROM team_uploads WHERE team_id=? AND path=?').get(id, path) as { mime: string } | undefined;
    return f?.mime.startsWith('image/') ? f.mime : undefined;
  }
  chat(id: string) {
    const run = this.get(id);
    const rows = this.store.db
      .prepare(
        `SELECT e.*,m.role,s.agent FROM events e JOIN team_members m ON m.session_id=e.session_id JOIN sessions s ON s.id=m.session_id
      WHERE m.team_id=? AND ((m.role='working' AND e.type IN ('assistant','user','team_notice','error')) OR e.type='team_review') ORDER BY e.ts DESC,e.rowid DESC LIMIT 10000`,
      )
      .all(id) as Array<{ agent: string; session_id: string; seq: number; job_id: string | null; type: string; data: string; ts: string }>;
    const messages: Array<{ id: string; role: string; text: string; attachments: unknown[]; ts: string; job_id: string | null }> = [];
    for (const row of rows.reverse()) {
      const data = JSON.parse(row.data);
      let text = String(data.text ?? data.message ?? '').replace(/(?:^|\n)TEAM_TURN: (CHAT|WORK|REVIEW)\s*$/, '');
      if (!text && !data.attachments?.length) continue;
      // Older runs stored their coordinator system prompt as a user event.
      if (row.type === 'user' && text.startsWith('You coordinate Companion Team run ')) {
        if (messages.some((m) => m.role === 'user')) continue;
        text = /User task:\n([\s\S]*?)\n\nFor frontend/.exec(text)?.[1] ?? run.prompt;
      }
      const role = row.type === 'team_review' ? 'system' : row.type === 'assistant' ? 'agy' : row.type === 'user' ? 'user' : 'system';
      const previous = messages.at(-1);
      if (row.type === 'assistant' && previous?.role === role && previous.job_id === row.job_id) previous.text += text;
      else messages.push({ id: `${row.session_id}:${row.seq}`, role, text, attachments: data.attachments ?? [], ts: row.ts, job_id: row.job_id });
    }
    for (const m of messages) if (m.role === 'agy') m.text = m.text.replace(/(?:^|\n)TEAM_TURN: (CHAT|WORK|REVIEW)\s*$/, '');
    return { run, messages: messages.slice(-1000) };
  }
  /** A status check must never cancel a worker or count as a prompt. */
  statusQuestion(id: string, text: string) {
    const run = this.get(id);
    if (!/^(?:\/?status|updates?|any updates?|status update|progress|how(?:'s| is) it going|what(?:'s| is) the status)[?!.]*$/i.test(text.trim())) return null;
    const sid = this.conversation(id)?.coordinator_id ?? this.members(id).find((s) => s.role === 'working')?.id;
    if (!sid) return null;
    const notes = this.view(id).members.flatMap((s) => {
      const job = s.jobs.find((j) => LIVE.includes(j.status));
      if (!job) return [];
      const name = s.agent === 'antigravity' ? 'AGY' : s.agent === 'cursor' ? 'Cursor' : s.agent;
      const waiting = s.approvals.find((a) => a.job_id === job.id);
      const latest = s.activity?.type === 'tool' ? clip(String(s.activity.data.title ?? ''), 140) : '';
      const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(job.started_at ?? job.created_at)) / 1000));
      const work = waiting ? 'Waiting for approval · ' + waiting.title : job.status === 'queued' ? 'Queued' : latest ? 'Latest action · ' + latest : 'Working';
      return [name + ' · ' + work + ' (' + Math.floor(elapsed / 60) + 'm ' + (elapsed % 60) + 's)'];
    });
    this.store.addEvent(sid, null, 'user', { text });
    this.store.addEvent(sid, null, 'team_notice', { text: [run.status, ...(notes.length ? notes : [run.detail])].join('\n') });
    return { run, steered: null, statusOnly: true };
  }

  async message(id: string, prompt: string, shown: string, files: AttachedFile[]) {
    const status = !files.length && this.statusQuestion(id, shown);
    if (status) return status;
    if (this.messaging.has(id)) throw new HttpError(409, 'Your previous message is still being delivered');
    this.messaging.add(id);
    try {
      let r = this.get(id);
      if (this.list().some((x) => x.id !== id && ACTIVE.includes(x.status) && x.cwd === r.cwd)) throw new HttpError(409, 'Another team is working in this checkout');
      let conversation = this.conversation(id);
      if (!conversation) {
        const coordinator = this.members(id).filter((s) => s.role === 'working' && s.agent === 'antigravity').at(-1);
        this.store.db.prepare('INSERT INTO team_conversations VALUES (?,?)').run(id, coordinator?.id ?? null);
        conversation = this.conversation(id)!;
      }
      this.registerUploads(id, files);
      const current = r.active_job ? this.store.getJob(r.active_job) : undefined;
      const candidate = conversation.coordinator_id ? this.store.getSession(conversation.coordinator_id) : undefined;
      const coordinator = candidate?.agent === 'antigravity' ? candidate : undefined;
      // Stop workers before steering so they cannot continue an obsolete instruction.
      const waitingOnApproval = current && this.store.pendingApprovals(current.session_id).some((a) => a.job_id === current.id);
      const stopping = this.liveJobs(r).filter((j) => j.id !== current?.id || r.stage !== 'working' || waitingOnApproval || !coordinator);
      for (const job of stopping) {
        this.store.db.prepare('INSERT OR IGNORE INTO team_superseded VALUES (?)').run(job.id);
        this.runner.cancel(job.id);
      }
      const deadline = Date.now() + 10_000;
      while (stopping.some((j) => this.runner.isRunning(j.id)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      if (stopping.some((j) => this.runner.isRunning(j.id))) throw new HttpError(409, 'The previous worker is still stopping; try again shortly');
      const combined = `${r.prompt}\n\nLatest owner message:\n${prompt}`;
      if (!waitingOnApproval && current && current.status === 'running' && r.active_session === coordinator?.id && coordinator) {
        const steeringPrompt = 'The owner has sent an update. Briefly acknowledge it in a short reply before using more tools, then follow the latest instruction:\n\n' + prompt;
        const steered = await this.runner.steer(coordinator, steeringPrompt, shown, files);
        if (steered) {
          this.patch(id, { prompt: combined.length > 80_000 ? combined.slice(0, 16_000) + '\n…\n' + combined.slice(-64_000) : combined, status: 'working', stage: 'working', pass: 1 });
          this.patch(id, { active_session: coordinator.id, active_job: steered.job.id, detail: 'AGY is following your latest message' });
          return { run: this.get(id), steered: steered.how };
        }
      }
      this.patch(id, { prompt: combined.length > 80_000 ? combined.slice(0, 16_000) + '\n…\n' + combined.slice(-64_000) : combined, status: 'working', stage: 'working', pass: 1 });
      r = this.get(id);
      if (current?.status === 'queued') this.runner.cancel(current.id);
      this.launch(
        r,
        coordinator?.agent_session_id
          ? 'The selected executor is cursor. Use companion/ask_agent with agent="cursor" (omit model) if you delegate non-UI implementation. Owner message:\n' + prompt
          : this.coordinatorPrompt(r),
        { files, shown },
      );
      return { run: this.get(id), steered: current && LIVE.includes(current.status) ? 'interrupted' : null };
    } finally {
      this.messaging.delete(id);
    }
  }
  private queuedDetail(r: TeamRun) {
    for (const job of this.store.jobsByStatus('running')) {
      const other = this.store.getSession(job.session_id);
      if (!other || other.cwd !== r.cwd || this.forSession(other.id)?.id === r.id) continue;
      const name = other.agent === 'cursor' ? 'Cursor' : other.agent === 'antigravity' ? 'AGY' : other.agent;
      return `AGY is waiting for the ${name} session in this checkout to finish`;
    }
    return 'AGY is queued';
  }
  /** Reserve a worker slot while coordinators wait for their delegated work. */
  canStart(s: SessionRow, running: SessionRow[], maxJobs: number) {
    const team = this.forSession(s.id);
    if (team && !ACTIVE.includes(team.status)) return false;
    // Never interleave an unrelated session with a team checkout, even between stages.
    const owner = this.list().find((r) => ACTIVE.includes(r.status) && r.cwd === s.cwd);
    if (owner && team?.id !== owner.id) return false;
    if (team && running.some((other) => other.cwd === s.cwd && this.forSession(other.id)?.id !== team.id)) return false;
    const teamCount = running.filter((other) => this.forSession(other.id)).length;
    if (!team) return running.length - teamCount < INDIVIDUAL_SLOTS;
    // Keep the last Team slot available for a delegated worker.
    return teamCount < maxJobs - (s.agent === 'antigravity' ? 1 : 0);
  }
  async waitForAction(s: SessionRow, kind: string, command: string | null | undefined, signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      const run = this.forSession(s.id);
      if (run && !ACTIVE.includes(run.status)) return false;
      if (this.actionAllowed(s, kind, command)) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }
  /** A coordinator must yield the checkout while its worker is writing. */
  actionAllowed(s: SessionRow, kind: string, command?: string | null) {
    const r = this.forSession(s.id);
    if (!r) return true;
    if (!ACTIVE.includes(r.status)) return false;
    if (kind === 'execute' && /^git\s+status(?:\s+(?:--short|--branch|--porcelain|-s|-sb))*\s*$/.test(command ?? '')) return true;
    if (s.agent !== 'antigravity' || !['edit', 'execute', 'delete', 'move'].includes(kind)) return true;
    return !this.members(r.id).some((other) => other.id !== s.id && other.role === 'cursor' && this.store.jobsForSession(other.id).some((j) => LIVE.includes(j.status)));
  }
}
