import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type AgentId = 'codex' | 'kiro' | 'antigravity' | 'cursor';
export type PermissionMode = 'ask' | 'edits' | 'auto';
export const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'edits', 'auto'];
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface SessionRow {
  id: string;
  project: string;
  agent: AgentId;
  model: string;
  title: string;
  mode: PermissionMode;
  cwd: string;
  worktree_branch: string | null;
  base_branch: string | null;
  agent_session_id: string | null;
  created_at: string;
  updated_at: string;
  last_seq: number;
}

export interface JobRow {
  id: string;
  session_id: string;
  prompt: string;
  status: JobStatus;
  needs_emulator: number;
  pid: number | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  error: string | null;
  stop_reason: string | null;
}

export interface EventRow {
  session_id: string;
  seq: number;
  job_id: string | null;
  type: string;
  data: string;
  ts: string;
}

export interface ApprovalRow {
  id: string;
  session_id: string;
  job_id: string;
  kind: string;
  title: string;
  detail: string;
  risk: string;
  status: ApprovalStatus;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export interface ApprovalScopeRow {
  approval_id: string;
  rememberable: number;
  label: string;
  reason: string;
  items: string;
  decision: string | null;
}

export interface GrantRow {
  id: string;
  owner: string;
  session_id: string;
  project: string;
  cwd: string;
  kind: string;
  target: string;
  label: string;
  approval_id: string | null;
  created_at: string;
  uses: number;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

export interface GrantAuditRow {
  id: string;
  ts: string;
  owner: string;
  session_id: string;
  job_ref: string | null;
  event: string;
  grant_ids: string;
  approval_id: string | null;
  label: string;
}

export interface RunRow {
  id: string;
  session_id: string;
  job_id: string;
  command: string;
  status: string;
  exit_code: number | null;
  ts: string;
  output_tail: string;
}

const now = () => new Date().toISOString();

/** Durable state in one SQLite file (WAL). Opened by one service process. */
export class Store {
  readonly db: DatabaseSync;
  private listeners = new Set<(e: EventRow) => void>();

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') {
      try {
        chmodSync(path, 0o600);
      } catch {}
      this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, title TEXT NOT NULL,
        mode TEXT NOT NULL, cwd TEXT NOT NULL, worktree_branch TEXT, base_branch TEXT, agent_session_id TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), prompt TEXT NOT NULL, status TEXT NOT NULL,
        needs_emulator INTEGER NOT NULL DEFAULT 0, pid INTEGER, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
        error TEXT, stop_reason TEXT);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS jobs_session ON jobs(session_id);
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL, job_id TEXT, type TEXT NOT NULL,
        data TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY (session_id, seq));
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), job_id TEXT NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, detail TEXT NOT NULL, risk TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
        decided_at TEXT, decided_by TEXT);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, job_id TEXT NOT NULL, command TEXT NOT NULL, status TEXT NOT NULL,
        exit_code INTEGER, ts TEXT NOT NULL, output_tail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- Remembered approvals (additive tables; existing tables are not altered).
      CREATE TABLE IF NOT EXISTS approval_scopes (
        approval_id TEXT PRIMARY KEY REFERENCES approvals(id), rememberable INTEGER NOT NULL, label TEXT NOT NULL,
        reason TEXT NOT NULL, items TEXT NOT NULL, decision TEXT);
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), project TEXT NOT NULL,
        cwd TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, label TEXT NOT NULL, approval_id TEXT,
        created_at TEXT NOT NULL, uses INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, revoked_at TEXT, revoked_by TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS grants_active ON grants(owner, session_id, project, cwd, kind, target) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS grants_session ON grants(session_id);
      CREATE TABLE IF NOT EXISTS grant_audit (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, owner TEXT NOT NULL, session_id TEXT NOT NULL, job_ref TEXT, event TEXT NOT NULL,
        grant_ids TEXT NOT NULL, approval_id TEXT, label TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS grant_audit_session ON grant_audit(session_id, ts);
      -- Attachments sent with a prompt (paths inside the checkout, no file bytes) and delegated child jobs.
      CREATE TABLE IF NOT EXISTS job_files (job_id TEXT PRIMARY KEY REFERENCES jobs(id), files TEXT NOT NULL);
      -- One-time tokens for the Approve/Deny buttons in phone notifications (hash only; the token lives in the notification).
      CREATE TABLE IF NOT EXISTS notify_tokens (
        approval_id TEXT PRIMARY KEY REFERENCES approvals(id), token_hash TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT);
      CREATE TABLE IF NOT EXISTS delegations (
        child_session_id TEXT PRIMARY KEY REFERENCES sessions(id), child_job_id TEXT NOT NULL, parent_session_id TEXT NOT NULL,
        parent_job_id TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
  }

  close() {
    this.db.close();
  }

  // ---- sessions
  createSession(s: Omit<SessionRow, 'id' | 'created_at' | 'updated_at' | 'last_seq' | 'agent_session_id'>): SessionRow {
    const row: SessionRow = { ...s, id: randomUUID(), agent_session_id: null, created_at: now(), updated_at: now(), last_seq: 0 };
    this.db
      .prepare(
        'INSERT INTO sessions (id, project, agent, model, title, mode, cwd, worktree_branch, base_branch, agent_session_id, created_at, updated_at, last_seq) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)',
      )
      .run(row.id, row.project, row.agent, row.model, row.title, row.mode, row.cwd, row.worktree_branch, row.base_branch, null, row.created_at, row.updated_at);
    return row;
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  }

  listSessions(limit = 100): SessionRow[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit) as unknown as SessionRow[];
  }

  updateSession(id: string, patch: Partial<Pick<SessionRow, 'model' | 'mode' | 'title' | 'agent_session_id'>>) {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE sessions SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => patch[k] ?? null), now(), id);
  }

  touchSession(id: string) {
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now(), id);
  }

  // ---- events
  onEvent(fn: (e: EventRow) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  addEvent(sessionId: string, jobId: string | null, type: string, data: unknown): EventRow {
    const ts = now();
    // One statement bumps the counter and returns it, so seq is gap-free and ordered per session.
    const r = this.db.prepare('UPDATE sessions SET last_seq = last_seq + 1, updated_at = ? WHERE id = ? RETURNING last_seq').get(ts, sessionId) as
      | { last_seq: number }
      | undefined;
    if (!r) throw new Error('no such session');
    const row: EventRow = { session_id: sessionId, seq: r.last_seq, job_id: jobId, type, data: JSON.stringify(data ?? {}), ts };
    this.db.prepare('INSERT INTO events (session_id, seq, job_id, type, data, ts) VALUES (?,?,?,?,?,?)').run(row.session_id, row.seq, row.job_id, row.type, row.data, row.ts);
    for (const l of this.listeners) {
      try {
        l(row);
      } catch {}
    }
    return row;
  }

  eventsAfter(sessionId: string, after: number, limit = 5000): EventRow[] {
    return this.db.prepare('SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(sessionId, after, limit) as unknown as EventRow[];
  }

  // ---- jobs
  createJob(sessionId: string, prompt: string, needsEmulator: boolean): JobRow {
    const row: JobRow = {
      id: randomUUID(),
      session_id: sessionId,
      prompt,
      status: 'queued',
      needs_emulator: needsEmulator ? 1 : 0,
      pid: null,
      created_at: now(),
      started_at: null,
      ended_at: null,
      error: null,
      stop_reason: null,
    };
    this.db
      .prepare('INSERT INTO jobs (id, session_id, prompt, status, needs_emulator, created_at) VALUES (?,?,?,?,?,?)')
      .run(row.id, row.session_id, row.prompt, row.status, row.needs_emulator, row.created_at);
    return row;
  }

  setJobFiles(jobId: string, files: unknown[]) {
    this.db.prepare('INSERT OR REPLACE INTO job_files (job_id, files) VALUES (?, ?)').run(jobId, JSON.stringify(files));
  }
  jobFiles<T = unknown>(jobId: string): T[] {
    const r = this.db.prepare('SELECT files FROM job_files WHERE job_id = ?').get(jobId) as { files: string } | undefined;
    try {
      return r ? (JSON.parse(r.files) as T[]) : [];
    } catch {
      return [];
    }
  }
  addDelegation(d: { child_session_id: string; child_job_id: string; parent_session_id: string; parent_job_id: string }) {
    this.db
      .prepare('INSERT INTO delegations (child_session_id, child_job_id, parent_session_id, parent_job_id, created_at) VALUES (?,?,?,?,?)')
      .run(d.child_session_id, d.child_job_id, d.parent_session_id, d.parent_job_id, now());
  }
  delegation(childSessionId: string) {
    return this.db.prepare('SELECT * FROM delegations WHERE child_session_id = ?').get(childSessionId) as
      | { child_session_id: string; child_job_id: string; parent_session_id: string; parent_job_id: string; created_at: string }
      | undefined;
  }
  getJob(id: string): JobRow | undefined {
    return this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
  }

  jobsForSession(sessionId: string): JobRow[] {
    return this.db.prepare('SELECT * FROM jobs WHERE session_id = ? ORDER BY created_at').all(sessionId) as unknown as JobRow[];
  }

  jobsByStatus(...statuses: JobStatus[]): JobRow[] {
    const q = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM jobs WHERE status IN (${q}) ORDER BY created_at`).all(...statuses) as unknown as JobRow[];
  }

  setJob(id: string, patch: Partial<Omit<JobRow, 'id' | 'session_id' | 'prompt' | 'created_at'>>) {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return;
    this.db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => (patch[k] ?? null) as never), id);
  }

  // ---- approvals
  createApproval(a: Omit<ApprovalRow, 'id' | 'status' | 'created_at' | 'decided_at' | 'decided_by'>): ApprovalRow {
    const row: ApprovalRow = { ...a, id: randomUUID(), status: 'pending', created_at: now(), decided_at: null, decided_by: null };
    this.db
      .prepare('INSERT INTO approvals (id, session_id, job_id, kind, title, detail, risk, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.session_id, row.job_id, row.kind, row.title, row.detail, row.risk, row.status, row.created_at);
    return row;
  }

  getApproval(id: string): ApprovalRow | undefined {
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
  }

  pendingApprovals(sessionId?: string): ApprovalRow[] {
    if (sessionId) return this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND session_id = ? ORDER BY created_at").all(sessionId) as unknown as ApprovalRow[];
    return this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all() as unknown as ApprovalRow[];
  }

  /** Decides a pending approval once. Returns false if it was already decided or expired. */
  decideApproval(id: string, status: Exclude<ApprovalStatus, 'pending'>, by: string): boolean {
    const r = this.db.prepare("UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").run(status, now(), by, id);
    return Number(r.changes) === 1;
  }

  expireApprovalsForJob(jobId: string) {
    this.db.prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE job_id = ? AND status = 'pending'").run(now(), jobId);
  }

  expireAllPending() {
    this.db.prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'").run(now());
  }

  // ---- notification button tokens
  setNotifyToken(approvalId: string, tokenHash: string) {
    this.db.prepare('INSERT OR REPLACE INTO notify_tokens (approval_id, token_hash, created_at, used_at) VALUES (?,?,?,NULL)').run(approvalId, tokenHash, now());
  }

  /** Burns the token for this approval. True only for the first call with the matching token. */
  consumeNotifyToken(approvalId: string, tokenHash: string): boolean {
    const r = this.db.prepare('UPDATE notify_tokens SET used_at = ? WHERE approval_id = ? AND token_hash = ? AND used_at IS NULL').run(now(), approvalId, tokenHash);
    return Number(r.changes) === 1;
  }

  // ---- remembered grants
  setApprovalScope(r: Omit<ApprovalScopeRow, 'decision'>) {
    this.db.prepare('INSERT OR REPLACE INTO approval_scopes (approval_id, rememberable, label, reason, items, decision) VALUES (?,?,?,?,?,NULL)').run(r.approval_id, r.rememberable, r.label, r.reason, r.items);
  }

  getApprovalScope(approvalId: string): ApprovalScopeRow | undefined {
    return this.db.prepare('SELECT * FROM approval_scopes WHERE approval_id = ?').get(approvalId) as ApprovalScopeRow | undefined;
  }

  setApprovalDecision(approvalId: string, decision: 'once' | 'always' | 'grant' | 'deny') {
    this.db.prepare('UPDATE approval_scopes SET decision = ? WHERE approval_id = ?').run(decision, approvalId);
  }

  /** Creates an active grant, or returns the existing active one for the same exact signature. */
  addGrant(g: Pick<GrantRow, 'owner' | 'session_id' | 'project' | 'cwd' | 'kind' | 'target' | 'label' | 'approval_id'>): GrantRow {
    this.db
      .prepare('INSERT OR IGNORE INTO grants (id, owner, session_id, project, cwd, kind, target, label, approval_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), g.owner, g.session_id, g.project, g.cwd, g.kind, g.target, g.label, g.approval_id, now());
    return this.findGrant(g.owner, g.session_id, g.project, g.cwd, g.kind, g.target)!;
  }

  /** The active grant for exactly this owner, session, project, checkout and signature. */
  findGrant(owner: string, sessionId: string, project: string, cwd: string, kind: string, target: string): GrantRow | undefined {
    return this.db
      .prepare('SELECT * FROM grants WHERE owner = ? AND session_id = ? AND project = ? AND cwd = ? AND kind = ? AND target = ? AND revoked_at IS NULL')
      .get(owner, sessionId, project, cwd, kind, target) as GrantRow | undefined;
  }

  getGrant(id: string): GrantRow | undefined {
    return this.db.prepare('SELECT * FROM grants WHERE id = ?').get(id) as GrantRow | undefined;
  }

  listGrants(sessionId: string, includeRevoked = false): GrantRow[] {
    const q = includeRevoked ? 'SELECT * FROM grants WHERE session_id = ? ORDER BY created_at DESC LIMIT 200' : 'SELECT * FROM grants WHERE session_id = ? AND revoked_at IS NULL ORDER BY created_at DESC';
    return this.db.prepare(q).all(sessionId) as unknown as GrantRow[];
  }

  useGrants(ids: string[]) {
    const st = this.db.prepare('UPDATE grants SET uses = uses + 1, last_used_at = ? WHERE id = ?');
    for (const id of ids) st.run(now(), id);
  }

  /** Revokes an active grant once. Returns false if it was already revoked or doesn't exist. */
  revokeGrant(id: string, by: string): boolean {
    const r = this.db.prepare('UPDATE grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL').run(now(), by, id);
    return Number(r.changes) === 1;
  }

  addGrantAudit(a: Omit<GrantAuditRow, 'id' | 'ts'>) {
    this.db
      .prepare('INSERT INTO grant_audit (id, ts, owner, session_id, job_ref, event, grant_ids, approval_id, label) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), now(), a.owner, a.session_id, a.job_ref, a.event, a.grant_ids, a.approval_id, a.label);
  }

  grantAudit(sessionId: string, limit = 200): GrantAuditRow[] {
    return this.db.prepare('SELECT * FROM grant_audit WHERE session_id = ? ORDER BY ts DESC LIMIT ?').all(sessionId, limit) as unknown as GrantAuditRow[];
  }

  // ---- runs (build/test commands seen in tool calls)
  addRun(r: Omit<RunRow, 'id' | 'ts'>) {
    this.db
      .prepare('INSERT INTO runs (id, session_id, job_id, command, status, exit_code, ts, output_tail) VALUES (?,?,?,?,?,?,?,?)')
      .run(randomUUID(), r.session_id, r.job_id, r.command, r.status, r.exit_code, now(), r.output_tail);
  }

  listRuns(limit = 100): RunRow[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY ts DESC LIMIT ?').all(limit) as unknown as RunRow[];
  }

  // ---- prefs
  getPref(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM prefs WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setPref(key: string, value: string) {
    this.db.prepare('INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
}
