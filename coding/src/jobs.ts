import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Store, JobRow, SessionRow, ApprovalRow, ApprovalScopeRow, GrantRow, PermissionMode } from './db.js';
import type { Adapter, TurnContext } from './agents/types.js';
import { decide, writesWithoutAsking, type ActionRequest } from './agents/policy.js';
import { clip, redact, redactDeep } from './sanitize.js';
import { actionScope, type ActionScope, type ScopeItem } from './grants.js';

export interface RunnerOptions {
  beforeStart?: (s:SessionRow)=>Promise<void>;
  canStart?: (s: SessionRow, running: SessionRow[]) => boolean;
  actionAllowed?: (s: SessionRow, kind: string, command?: string | null) => boolean;
  waitForAction?: (s: SessionRow, kind: string, command: string | null | undefined, signal: AbortSignal) => Promise<boolean>;
  runtimeFor?: (s: SessionRow) => TurnContext['runtime'];
  maxJobs: number;
  agentPath: string;
  emulatorLock: string;
  approvalTimeoutMs?: number;
  jobTimeoutMs?: number;
  /** cwd check before every start: the allowlist may have changed since the session was created. */
  assertCwd: (cwd: string) => string;
  /** The verified owner login. Remembered grants only match for this owner; null means none match. */
  owner?: () => string | null;
  /** Tool servers given to ACP agents for a turn (the "ask another agent" tool). */
  mcpFor?: (s: SessionRow, jobId: string) => McpServer[];
}

export type Decision = 'approve' | 'always' | 'deny';
type SteerFn = (text: string, images: Array<{ mime: string; abs: string }>) => Promise<boolean>;
export type McpServer = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };
export interface AttachedFile {
  name: string;
  kind: string;
  mime: string;
  path: string;
  abs: string;
  textPath?: string;
}

type Waiter = {
  resolve: (ok: boolean) => void;
  sessionId: string;
  /** The agent action behind an approval, so switching the session to "Approve for me" can answer it. */
  action?: { cwd: string; request: ActionRequest };
};

export function approvalView(a: ApprovalRow, scope?: ApprovalScopeRow) {
  return {
    id: a.id,
    session_id: a.session_id,
    job_id: a.job_id,
    kind: a.kind,
    title: a.title,
    detail: a.detail,
    risk: a.risk,
    status: a.status,
    created_at: a.created_at,
    decided_at: a.decided_at,
    // What "Always approve for this session" would cover (exact scope), or why only "Approve once" is offered.
    scope: scope ? { rememberable: Boolean(scope.rememberable), label: scope.label, reason: scope.reason } : { rememberable: false, label: '', reason: 'approve once only' },
    // once | always | grant (auto-approved by an earlier "Always approve") | deny | null
    decision: scope?.decision ?? null,
  };
}

export function grantView(g: GrantRow) {
  return { id: g.id, session_id: g.session_id, project: g.project, kind: g.kind, label: g.label, created_at: g.created_at, uses: g.uses, last_used_at: g.last_used_at, revoked_at: g.revoked_at };
}

/**
 * Runs agent turns. At most `maxJobs` run at once and one per session; sessions in the same checkout run side by
 * side (each start notes the others), and jobs that need the emulator take turns on its lock.
 */
export class JobRunner {
  private running = new Map<string, { ctrl: AbortController; proc?: ChildProcess; sessionId: string; steer?: SteerFn | null }>();
  /** Jobs started by another agent's "ask another agent" call; they may share the waiting parent's checkout. */
  private delegated = new Set<string>();
  /** Jobs that replace an interrupted turn (steering on agents without turn/steer); they start before older queued ones. */
  private first = new Set<string>();
  private waiters = new Map<string, Waiter>();
  private emulatorHolder: string | null = null;
  private pumping = false;
  private stopping = false;
  readonly approvalTimeoutMs: number;

  constructor(
    private store: Store,
    private adapters: Record<string, Adapter>,
    private opts: RunnerOptions,
  ) {
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? 30 * 60_000;
  }

  /** Startup: jobs that were running when the service stopped are marked interrupted; queued ones run again. */
  reconcile() {
    for (const j of this.store.jobsByStatus('running')) {
      if (j.pid) killGroupIfAgent(j.pid);
      this.store.setJob(j.id, { status: 'interrupted', ended_at: new Date().toISOString(), error: 'The coding service restarted while this job was running. Send the prompt again to continue.', pid: null });
      this.store.addEvent(j.session_id, j.id, 'status', { status: 'interrupted', jobId: j.id });
      this.store.addEvent(j.session_id, j.id, 'error', { message: 'Interrupted: the coding service restarted while this job was running.' });
    }
    for (const a of this.store.pendingApprovals()) {
      this.store.decideApproval(a.id, 'expired', 'service-restart');
      const row = this.store.getApproval(a.id)!;
      this.store.addEvent(a.session_id, a.job_id.startsWith('terminal:') ? null : a.job_id, 'approval', { approval: this.view(row) });
    }
    this.pump();
  }

  /**
   * Queues a turn. `prompt` is what the agent gets; `shown` (default: prompt) is what the transcript shows, and
   * `files` are the attachments (saved in the checkout) listed under the message.
   */
  enqueue(session: SessionRow, prompt: string, needsEmulator: boolean, opts: { shown?: string; files?: AttachedFile[]; delegated?: boolean; first?: boolean; defer?: boolean } = {}): JobRow {
    const job = this.store.createJob(session.id, prompt, needsEmulator);
    if (opts.files?.length) this.store.setJobFiles(job.id, opts.files);
    if (opts.delegated) this.delegated.add(job.id);
    if (opts.first) this.first.add(job.id);
    this.store.addEvent(session.id, job.id, 'user', { text: opts.shown ?? prompt, ...(opts.files?.length ? { attachments: opts.files.map((f) => ({ name: f.name, kind: f.kind, path: f.path })) } : {}) });
    this.store.addEvent(session.id, job.id, 'status', { status: 'queued', jobId: job.id });
    if (!opts.defer) this.pump();
    return this.store.getJob(job.id)!;
  }

  /** The running job of a session, if any. */
  runningJob(sessionId: string): JobRow | undefined {
    for (const [id, r] of this.running) if (r.sessionId === sessionId) return this.store.getJob(id);
    return undefined;
  }
  /**
   * A message sent while the agent is working. Codex adds it to the running turn (turn/steer). Kiro and
   * Antigravity have no way to add to a running turn over ACP, so the current turn is stopped and the message
   * runs next in the same conversation (the agent resumes its own history). Returns null when nothing is running,
   * so the caller queues it normally.
   */
  async steer(session: SessionRow, prompt: string, shown: string, files: AttachedFile[]): Promise<{ how: 'added' | 'interrupted'; job: JobRow } | null> {
    const cur = this.runningJob(session.id);
    if (!cur) return null;
    const r = this.running.get(cur.id);
    const images = files.filter((f) => f.kind === 'image').map((f) => ({ mime: f.mime, abs: f.abs }));
    if (r?.steer && (await r.steer(prompt, images))) {
      this.store.addEvent(session.id, cur.id, 'user', { text: shown, steer: 'added', ...(files.length ? { attachments: files.map((f) => ({ name: f.name, kind: f.kind, path: f.path })) } : {}) });
      return { how: 'added', job: cur };
    }
    const note = '[The owner interrupted your previous turn to steer you. Continue from where you were, taking this into account.]\n\n';
    const job = this.enqueue(session, note + prompt, Boolean(cur.needs_emulator), { shown, files, first: true });
    this.store.addEvent(session.id, cur.id, 'status', { status: 'cancelling', jobId: cur.id, reason: 'steered' });
    this.cancel(cur.id);
    return { how: 'interrupted', job };
  }
  cancel(jobId: string): boolean {
    const j = this.store.getJob(jobId);
    if (!j) return false;
    if (j.status === 'queued') {
      this.store.setJob(j.id, { status: 'cancelled', ended_at: new Date().toISOString() });
      this.store.addEvent(j.session_id, j.id, 'status', { status: 'cancelled', jobId: j.id });
      return true;
    }
    const r = this.running.get(jobId);
    if (r) {
      this.store.addEvent(j.session_id, j.id, 'status', { status: 'cancelling', jobId: j.id });
      r.ctrl.abort();
      return true;
    }
    return false;
  }

  isRunning(jobId: string) {
    return this.running.has(jobId);
  }

  activeCount() {
    return this.running.size;
  }

  view(a: ApprovalRow) {
    return approvalView(a, this.store.getApprovalScope(a.id));
  }

  private emitApproval(a: ApprovalRow) {
    this.store.addEvent(a.session_id, a.job_id.startsWith('terminal:') ? null : a.job_id, 'approval', { approval: this.view(this.store.getApproval(a.id) ?? a) });
  }

  /**
   * The active grants that cover every item of `items` for this owner, session, project and checkout, or
   * null when any item is not covered. Exact signature equality only.
   */
  private covering(sessionId: string, items: ScopeItem[]): GrantRow[] | null {
    const owner = this.opts.owner?.() ?? null;
    const s = this.store.getSession(sessionId);
    if (!owner || !s || !items.length) return null;
    const out: GrantRow[] = [];
    for (const it of items) {
      const g = this.store.findGrant(owner, s.id, s.project, s.cwd, it.kind, it.target);
      if (!g) return null;
      out.push(g);
    }
    return out;
  }

  private scopeItems(approvalId: string): { scope: ApprovalScopeRow; items: ScopeItem[] } | null {
    const scope = this.store.getApprovalScope(approvalId);
    if (!scope || !scope.rememberable) return null;
    try {
      const items = JSON.parse(scope.items) as ScopeItem[];
      return Array.isArray(items) && items.length ? { scope, items } : null;
    } catch {
      return null;
    }
  }

  /**
   * Owner decision on a pending approval. The approval must belong to `sessionId`, still be pending, and have
   * a live waiter (the agent is actually blocked on it). "always" additionally records a grant for the exact
   * scope shown on the card; it is refused for actions that can only be approved once. Returns an error
   * string, or null on success.
   */
  decide(approvalId: string, sessionScope: string | null, decision: Decision, by: string): string | null {
    const a = this.store.getApproval(approvalId);
    if (!a) return 'unknown approval';
    if (sessionScope && a.session_id !== sessionScope) return 'approval belongs to another session';
    if (a.status !== 'pending') return `approval already ${a.status}`;
    const w = this.waiters.get(approvalId);
    if (!w || w.sessionId !== a.session_id) {
      this.store.decideApproval(a.id, 'expired', by);
      return 'approval expired (the action is no longer waiting)';
    }
    let remember: { scope: ApprovalScopeRow; items: ScopeItem[] } | null = null;
    let session: SessionRow | undefined;
    if (decision === 'always') {
      const sc = this.store.getApprovalScope(a.id);
      remember = this.scopeItems(a.id);
      if (!remember) return `this action can only be approved once: ${sc?.reason ?? 'no remembered scope'}`;
      const owner = this.opts.owner?.() ?? null;
      if (!owner || owner.toLowerCase() !== by.toLowerCase()) return 'only the verified owner can remember approvals';
      session = this.store.getSession(a.session_id);
      if (!session) return 'unknown session';
    }
    if (!this.store.decideApproval(a.id, decision === 'deny' ? 'denied' : 'approved', by)) return 'approval already decided';
    this.waiters.delete(approvalId);
    if (this.store.getApprovalScope(a.id)) this.store.setApprovalDecision(a.id, decision === 'always' ? 'always' : decision === 'deny' ? 'deny' : 'once');
    if (remember && session) {
      const grants = remember.items.map((it) =>
        this.store.addGrant({ owner: this.opts.owner!()!, session_id: session!.id, project: session!.project, cwd: session!.cwd, kind: it.kind, target: it.target, label: it.label, approval_id: a.id }),
      );
      this.store.addGrantAudit({ owner: by, session_id: a.session_id, job_ref: a.job_id, event: 'grant_created', grant_ids: grants.map((g) => g.id).join(','), approval_id: a.id, label: clip(redact(remember.scope.label), 400) });
      this.store.addEvent(a.session_id, null, 'grants', { session_id: a.session_id, grants: this.store.listGrants(a.session_id).map(grantView) });
    }
    this.emitApproval(a);
    w.resolve(decision !== 'deny');
    // Other actions in this session already waiting on a scope the new grant now covers are answered too.
    if (remember) this.resolveCovered(a.session_id);
    return null;
  }

  /** Approves pending approvals in `sessionId` whose whole scope is covered by active grants. */
  private resolveCovered(sessionId: string) {
    for (const p of this.store.pendingApprovals(sessionId)) {
      const w = this.waiters.get(p.id);
      const r = this.scopeItems(p.id);
      if (!w || !r) continue;
      const grants = this.covering(sessionId, r.items);
      if (!grants) continue;
      if (!this.store.decideApproval(p.id, 'approved', `grant:${grants.map((g) => g.id).join(',')}`)) continue;
      this.waiters.delete(p.id);
      this.store.setApprovalDecision(p.id, 'grant');
      this.store.useGrants(grants.map((g) => g.id));
      this.store.addGrantAudit({ owner: grants[0]!.owner, session_id: sessionId, job_ref: p.job_id, event: 'grant_used', grant_ids: grants.map((g) => g.id).join(','), approval_id: p.id, label: clip(redact(r.scope.label), 400) });
      this.emitApproval(p);
      w.resolve(true);
    }
  }

  /**
   * Changes a session's permission mode. Takes effect for the next action, including in a turn that is already
   * running. Switching to "auto" also answers agent actions already waiting in this session that auto mode
   * allows (high-risk ones keep waiting). Refused while another session writing the same checkout without
   * asking is running, so two agents never write one checkout at once. Returns an error string or null.
   */
  setMode(sessionId: string, mode: PermissionMode, by: string): string | null {
    const s = this.store.getSession(sessionId);
    if (!s) return 'unknown session';
    if (s.mode === mode) return null;
    if (s.agent === 'cursor' && this.store.jobsForSession(s.id).some(j=>j.status==='running'))
      return 'Finish the current Cursor turn before changing permissions.';
    this.store.updateSession(s.id, { mode });
    this.store.addEvent(s.id, null, 'mode', { session_id: s.id, mode, by });
    if (mode !== 'auto') return null;
    for (const p of this.store.pendingApprovals(s.id)) {
      const w = this.waiters.get(p.id);
      if (!w?.action) continue;
      if (decide(mode, w.action.cwd, w.action.request).verdict !== 'allow') continue;
      if (!this.store.decideApproval(p.id, 'approved', 'mode:auto')) continue;
      this.waiters.delete(p.id);
      this.emitApproval(p);
      w.resolve(true);
    }
    return null;
  }
  /** Revokes one grant of `sessionId`. Future matching actions ask again. Returns an error string or null. */
  revokeGrant(grantId: string, sessionId: string | null, by: string): string | null {
    const g = this.store.getGrant(grantId);
    if (!g) return 'unknown grant';
    if (sessionId && g.session_id !== sessionId) return 'grant belongs to another session';
    if (!this.store.revokeGrant(g.id, by)) return 'grant already revoked';
    this.store.addGrantAudit({ owner: by, session_id: g.session_id, job_ref: null, event: 'grant_revoked', grant_ids: g.id, approval_id: g.approval_id, label: clip(redact(g.label), 400) });
    this.store.addEvent(g.session_id, null, 'grants', { session_id: g.session_id, grants: this.store.listGrants(g.session_id).map(grantView) });
    return null;
  }

  /**
   * Creates an approval and waits for the owner. When `scope` is fully covered by an earlier "Always approve"
   * grant in this session, the approval is recorded as approved by that grant (audited) and nothing waits.
   * Abort or timeout expires a pending approval (treated as deny).
   */
  requestApproval(
    sessionId: string,
    jobRef: string,
    a: { kind: string; title: string; detail: string; risk: string; scope?: ActionScope; action?: { cwd: string; request: ActionRequest }; preApprovedBy?: string },
    signal?: AbortSignal,
  ): { approval: ApprovalRow; decision: Promise<boolean> } {
    const row = this.store.createApproval({ session_id: sessionId, job_id: jobRef, kind: a.kind, title: clip(redact(a.title), 300), detail: clip(redact(a.detail), 4000), risk: a.risk });
    const sc = a.scope;
    if (sc) this.store.setApprovalScope({ approval_id: row.id, rememberable: sc.rememberable ? 1 : 0, label: clip(redact(sc.label), 400), reason: clip(sc.reason, 300), items: JSON.stringify(sc.rememberable ? sc.items : []) });
    const eventJob = jobRef.startsWith('terminal:') ? null : jobRef;
    // "Approve for me": recorded as approved by the mode, nothing waits.
    if (a.preApprovedBy && this.store.decideApproval(row.id, 'approved', a.preApprovedBy)) {
      const done = this.store.getApproval(row.id)!;
      this.store.addEvent(sessionId, eventJob, 'approval', { approval: this.view(done) });
      return { approval: done, decision: Promise.resolve(true) };
    }
    const grants = sc?.rememberable ? this.covering(sessionId, sc.items) : null;
    if (grants && this.store.decideApproval(row.id, 'approved', `grant:${grants.map((g) => g.id).join(',')}`)) {
      this.store.setApprovalDecision(row.id, 'grant');
      this.store.useGrants(grants.map((g) => g.id));
      this.store.addGrantAudit({ owner: grants[0]!.owner, session_id: sessionId, job_ref: jobRef, event: 'grant_used', grant_ids: grants.map((g) => g.id).join(','), approval_id: row.id, label: clip(redact(sc!.label), 400) });
      const done = this.store.getApproval(row.id)!;
      this.store.addEvent(sessionId, eventJob, 'approval', { approval: this.view(done) });
      return { approval: done, decision: Promise.resolve(true) };
    }
    this.store.addEvent(sessionId, eventJob, 'approval', { approval: this.view(row) });
    const decision = new Promise<boolean>((resolve) => {
      const expire = (why: string) => {
        if (!this.waiters.has(row.id)) return;
        this.waiters.delete(row.id);
        if (this.store.decideApproval(row.id, 'expired', why)) this.store.addEvent(sessionId, eventJob, 'approval', { approval: this.view(this.store.getApproval(row.id)!) });
        resolve(false);
      };
      const t = setTimeout(() => expire('timeout'), this.approvalTimeoutMs);
      t.unref();
      const onAbort = () => expire('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(row.id, {
        sessionId,
        action: a.action,
        resolve: (ok) => {
          clearTimeout(t);
          signal?.removeEventListener('abort', onAbort);
          resolve(ok);
        },
      });
    });
    return { approval: row, decision };
  }

  private canStart(j: JobRow, s: SessionRow, startedSessions: Set<string>, editCwds: Set<string>) {
    if (startedSessions.has(s.id)) return false;
    if (this.opts.canStart && !this.opts.canStart(s, [...this.running.values()].map((r) => this.store.getSession(r.sessionId)!).filter(Boolean))) return false;
    if (j.needs_emulator && this.emulatorHolder) return false;
    return true;
  }

  pump() {
    if (this.pumping || this.stopping) return;
    this.pumping = true;
    try {
      const busySessions = new Set<string>();
      const editCwds = new Set<string>();
      for (const r of this.running.values()) {
        busySessions.add(r.sessionId);
        const s = this.store.getSession(r.sessionId);
        if (s && writesWithoutAsking(s.mode)) editCwds.add(s.cwd);
      }
      const queued = this.store.jobsByStatus('queued');
      queued.sort((a, b) => Number(this.first.has(b.id)) - Number(this.first.has(a.id)));
      for (const j of queued) {
        if (this.running.size >= this.opts.maxJobs) break;
        const s = this.store.getSession(j.session_id);
        if (!s) continue;
        if (!this.canStart(j, s, busySessions, editCwds)) continue;
        busySessions.add(s.id);
        if (writesWithoutAsking(s.mode)) editCwds.add(s.cwd);
        const ctrl = new AbortController();
        this.running.set(j.id, { ctrl, sessionId: s.id });
        this.store.setJob(j.id, { status: 'running', started_at: new Date().toISOString() });
        this.first.delete(j.id);
        // Sessions run side by side like separate CLI windows. Several agents in one checkout can edit the same
        // files, so say so in the transcript (a worktree session keeps them apart).
        const others = [...this.running.values()].filter((r) => r.sessionId !== s.id).map((r) => this.store.getSession(r.sessionId)).filter((o) => o && o.cwd === s.cwd);
        if (others.length && !this.delegated.has(j.id))
          this.store.addEvent(s.id, j.id, 'tool', {
            id: `shared-${j.id}`,
            title: `Also working in this folder: ${others.map((o) => `${o!.agent} (${clip(o!.title, 40)})`).join(', ')}`,
            status: 'info',
            detail: 'Both agents can change the same files. Start a session with "Separate worktree" to keep their changes apart.',
          });
        void this.runJob(j, s, ctrl).finally(() => {
          this.running.delete(j.id);
          this.delegated.delete(j.id);
          this.pump();
        });
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runJob(j: JobRow, s: SessionRow, ctrl: AbortController) {
    const adapter = this.adapters[s.agent];
    let buf = '';
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer), (flushTimer = null);
      if (!buf) return;
      const text = redact(buf);
      buf = '';
      this.store.addEvent(s.id, j.id, 'assistant', { text, delta: true });
    };
    let hadText = false;
    let toolSinceText = false;
    const emit = (type: string, data: unknown) => {
      if (type === 'tool') toolSinceText = true;
      flush();
      this.store.addEvent(s.id, j.id, type, redactDeep(data));
    };
    let release: (() => void) | null = null;
    const timeout = setTimeout(() => {
      emit('error', { message: 'Job hit the 2 hour limit and was stopped.' });
      ctrl.abort();
    }, this.opts.jobTimeoutMs ?? 2 * 3600_000);
    timeout.unref();
    try {
      await this.opts.beforeStart?.(s);
      if (!adapter) throw new Error(`no adapter for ${s.agent}`);
      const cwd = this.opts.assertCwd(s.cwd);
      if (j.needs_emulator) {
        emit('status', { status: 'waiting_emulator', jobId: j.id });
        this.emulatorHolder = j.id;
        release = await acquireFlock(this.opts.emulatorLock, ctrl.signal);
        if (ctrl.signal.aborted) throw new Error('cancelled');
      }
      emit('status', { status: 'running', jobId: j.id });
      const ctx: TurnContext = {
        runtime: this.opts.runtimeFor?.(s),
        sessionId: s.id,
        jobId: j.id,
        cwd,
        model: s.model,
        mode: s.mode,
        prompt: j.prompt,
        images: this.store
          .jobFiles<AttachedFile>(j.id)
          .filter((f) => f.kind === 'image')
          .map((f) => ({ mime: f.mime, abs: f.abs })),
        mcpServers: this.opts.mcpFor?.(s, j.id) ?? [],
        setSteer: (fn) => {
          const r = this.running.get(j.id);
          if (r) r.steer = fn;
        },
        agentSessionId: s.agent_session_id,
        agentPath: this.opts.agentPath,
        signal: ctrl.signal,
        emit,
        text: (d) => {
          // Text before and after a tool call are separate paragraphs, not one run-on sentence.
          if (toolSinceText && hadText && !d.startsWith('\n')) d = `\n\n${d}`;
          toolSinceText = false;
          hadText = true;
          buf += d;
          if (buf.length > 4000) flush();
          else if (!flushTimer) flushTimer = setTimeout(flush, 250);
        },
        authorize: async (a: ActionRequest & { title: string; detail: string }) => {
          if (this.opts.actionAllowed && !this.opts.actionAllowed(s, a.kind, a.command)) {
            if (!this.opts.waitForAction) return false;
            const id=`team-wait-${j.id}`;
            emit('tool',{id,title:'Waiting for the executor to finish with shared files',status:'waiting'});
            if (!await this.opts.waitForAction(s,a.kind,a.command,ctrl.signal)) return false;
            emit('tool',{id,title:'Shared files are available; continuing',status:'completed'});
          }
          // The mode is read per action, so switching to or from "Approve for me" applies mid-turn.
          const v = decide(this.store.getSession(s.id)?.mode ?? s.mode, cwd, a);
          if (v.verdict === 'allow') return true;
          if (v.verdict === 'deny') {
            emit('tool', { id: `policy-${Date.now()}`, title: `Blocked: ${a.title}`, status: 'denied', detail: v.reason });
            return false;
          }
          flush();
          const detail = [a.detail, `policy: ${v.reason}`, a.paths.length ? `paths: ${a.paths.join(', ')}` : ''].filter(Boolean).join('\n');
          // Server-side remembered grants: the same exact scope in this session is answered without asking.
          const scope = actionScope(cwd, a, v.risk);
          const request: ActionRequest = { kind: a.kind, command: a.command ?? null, paths: a.paths };
          const { approval, decision } = this.requestApproval(s.id, j.id, { kind: a.kind, title: a.title, detail, risk: v.risk, scope, action: { cwd, request } }, ctrl.signal);
          if (approval.status !== 'pending') return decision;
          emit('status', { status: 'waiting_approval', jobId: j.id });
          const ok = await decision;
          if (!ctrl.signal.aborted) emit('status', { status: 'running', jobId: j.id });
          return ok;
        },
        setAgentSessionId: (id) => {
          if (/^[A-Za-z0-9._:-]{1,128}$/.test(id)) this.store.updateSession(s.id, { agent_session_id: id });
        },
        onProcess: (p) => {
          const r = this.running.get(j.id);
          if (r) r.proc = p;
          if (p.pid) this.store.setJob(j.id, { pid: p.pid });
        },
        recordRun: (command, status, exitCode, output) => {
          this.store.addRun({ session_id: s.id, job_id: j.id, command: clip(redact(command), 500), status, exit_code: exitCode, output_tail: redact(output.slice(-4000)) });
        },
      };
      const res = await adapter.run(ctx);
      flush();
      const status = this.stopping ? 'interrupted' : ctrl.signal.aborted ? 'cancelled' : res.status;
      const error = status === 'interrupted' ? 'The coding service was stopped while this job was running. Send the prompt again to continue.' : res.error ? redact(res.error) : null;
      this.store.setJob(j.id, { status, ended_at: new Date().toISOString(), error, stop_reason: res.stopReason ?? null, pid: null });
      if (status === 'interrupted') emit('error', { message: 'Interrupted: the coding service was stopped while this job was running. Send the prompt again to continue.' });
      else if (res.error && status === 'failed') emit('error', { message: res.error });
      const secs = Math.round((Date.now() - Date.parse(this.store.getJob(j.id)?.started_at ?? new Date().toISOString())) / 1000);
      const summary =
        status === 'completed' ? `${adapter.name} finished in ${secs}s (${res.stopReason ?? 'done'}). See Diff for any file changes.` : status === 'cancelled' ? `Stopped after ${secs}s.` : status === 'interrupted' ? 'Interrupted by a service restart.' : `Failed after ${secs}s: ${error ?? 'unknown error'}`;
      emit('result', { status, stopReason: res.stopReason ?? null, jobId: j.id, title: 'Turn finished', summary });
      emit('status', { status, jobId: j.id });
    } catch (e) {
      flush();
      const cancelled = ctrl.signal.aborted;
      const status = this.stopping ? 'interrupted' : cancelled ? 'cancelled' : 'failed';
      const msg = cancelled ? null : redact(clip((e as Error).message, 600));
      this.store.setJob(j.id, { status, ended_at: new Date().toISOString(), error: msg, pid: null });
      if (msg) emit('error', { message: msg });
      emit('status', { status, jobId: j.id });
    } finally {
      clearTimeout(timeout);
      this.store.expireApprovalsForJob(j.id);
      if (release) release();
      if (this.emulatorHolder === j.id) this.emulatorHolder = null;
    }
  }

  /** Service shutdown: running jobs end as interrupted (not cancelled); queued ones stay queued for the next start. */
  async shutdown() {
    this.stopping = true;
    for (const r of this.running.values()) r.ctrl.abort();
    const t0 = Date.now();
    while (this.running.size && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 100));
  }
}

/** Holds an exclusive flock on `path` (shared with the emulator scripts) until the returned release is called. */
export function acquireFlock(path: string, signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    // Fixed argv; `cat` keeps the lock until our stdin closes (also if this service dies).
    const p = spawn('flock', ['-x', path, 'sh', '-c', 'echo locked; exec cat'], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    const release = () => {
      try {
        p.stdin?.end();
        if (p.pid) process.kill(-p.pid, 'SIGTERM');
      } catch {}
    };
    const onAbort = () => {
      release();
      reject(new Error('cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.on('error', (e) => reject(e));
    p.stdout!.once('data', () => {
      signal.removeEventListener('abort', onAbort);
      resolve(release);
    });
  });
}

/** Kills a leftover process group from before a restart, only if its leader is still one of our agent CLIs. */
function killGroupIfAgent(pid: number) {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (!/(kiro-cli|codex|agy|cursor-agent)/.test(cmd)) return;
    process.kill(-pid, 'SIGKILL');
  } catch {}
}
