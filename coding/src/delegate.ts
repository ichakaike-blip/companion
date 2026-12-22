import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { Store, SessionRow, AgentId } from './db.js';
import type { JobRunner, McpServer } from './jobs.js';
import type { ModelCatalog } from './agents/models.js';
import { HttpError } from './projects.js';
import type { Teams } from './teams.js';
import { clip, redact } from './sanitize.js';
/**
 * "Ask another agent": a Kiro or Antigravity turn gets a small tool server (mcp-delegate.ts) that can start a
 * session for another agent in the same checkout and read its reply. Each running parent job has its own token;
 * it only works while that job runs. Delegated sessions never get the tool themselves (no chains or loops), use
 * the parent's permission mode, and their approvals show up for the owner like any other session.
 */
const NAMES: Record<AgentId, string> = { cursor: 'Cursor', kiro: 'Kiro', antigravity: 'Antigravity', codex: 'Codex' };
const ACP: AgentId[] = ['kiro', 'antigravity', 'cursor'];
export class Delegations {
  private tokens = new Map<string, Buffer>();
  constructor(
    private store: Store,
    private runner: () => JobRunner,
    private catalog: ModelCatalog,
    private opts: { baseUrl: string; nodePath: string; scriptPath: string; teams?: Teams },
  ) {}
  /** Tool servers for one turn: only ACP agents, only top-level (non-delegated) sessions. */
  mcpFor(s: SessionRow, jobId: string): McpServer[] {
    if (!ACP.includes(s.agent) || this.store.delegation(s.id)) return [];
    const tok = randomBytes(24);
    this.tokens.set(jobId, tok);
    const team = this.opts.teams?.forSession(s.id);
    const others = team && this.opts.teams!.isChat(team.id) ? [team.executor,'codex'] : team ? [team.executor] : (Object.keys(NAMES) as AgentId[]).filter((a) => a !== s.agent && a !== 'antigravity');
    return [
      {
        name: 'companion',
        command: this.opts.nodePath,
        args: [this.opts.scriptPath],
        env: [
          { name: 'COMPANION_DELEGATE_URL', value: this.opts.baseUrl },
          { name: 'COMPANION_DELEGATE_JOB', value: jobId },
          { name: 'COMPANION_DELEGATE_TOKEN', value: tok.toString('hex') },
          ...(team ? [{name:'COMPANION_TEAM_REVIEW',value:'1'}] : []),
          { name: 'COMPANION_DELEGATE_AGENTS', value: others.join(',') },
        ],
      },
    ];
  }
  /** The running parent job a tool call belongs to, or an HttpError. */
  verify(jobId: unknown, token: unknown) {
    const id = typeof jobId === 'string' ? jobId : '';
    const want = this.tokens.get(id);
    const got = typeof token === 'string' && /^[0-9a-f]{48}$/.test(token) ? Buffer.from(token, 'hex') : null;
    if (!want || !got || got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'bad delegate token');
    const job = this.store.getJob(id);
    if (!job || job.status !== 'running') {
      this.tokens.delete(id);
      throw new HttpError(401, 'the asking turn has ended');
    }
    return job;
  }
  async start(parentJobId: string, b: any) {
    const parentJob = this.store.getJob(parentJobId)!;
    const parent = this.store.getSession(parentJob.session_id)!;
    const agent = b?.agent as AgentId;
    if (!Object.hasOwn(NAMES,agent) || agent === 'antigravity' || agent === parent.agent) throw new HttpError(400, `agent must be one of ${(Object.keys(NAMES) as AgentId[]).filter((a) => a !== parent.agent && a !== 'antigravity').join(', ')}`);
    if (typeof b?.prompt !== 'string' || !b.prompt.trim()) throw new HttpError(400, 'prompt is required');
    if (b.prompt.length > 20_000) throw new HttpError(413, 'prompt too long');
    let team = this.opts.teams?.forSession(parent.id);
    if (team) {
      if (!['working','reviewing','fixing'].includes(team.status)) throw new HttpError(409, 'Team run is stopped');
      if (agent==='codex' && parent.agent==='antigravity' && this.opts.teams!.isChat(team.id)) {
        if (parentJob.status!=='running' || team.active_job!==parentJobId) throw new HttpError(409,'The asking turn has ended');
        this.store.addEvent(parent.id,parentJobId,'review_request',{text:b.prompt.trim()});
        return {agent,status:'scheduled',reply:'Codex will review once you finish this turn. Do not wait or repeat the results. End with TEAM_TURN: REVIEW for review only, or TEAM_TURN: WORK for completed implementation.'};
      }
      if (agent !== team.executor || parent.agent !== 'antigravity') throw new HttpError(400, `Team coordinator delegates implementation only to ${NAMES[team.executor]}; Codex review is automatic`);
    }
    const cat = await (team ? this.opts.teams!.profiles.get(agent) : this.catalog.get(agent));
    if (!cat.available) throw new HttpError(503, `${NAMES[agent]} is not available: ${cat.reason ?? 'unknown reason'}`);
    if (this.store.getJob(parentJobId)?.status !== 'running') throw new HttpError(409, 'The asking turn has ended');
    if (team && this.opts.teams!.members(team.id).filter((s) => ['kiro','cursor'].includes(s.role) && this.store.delegation(s.id)?.parent_job_id === parentJobId).length >= 12) throw new HttpError(409, 'Worker task limit reached for this pass');
    if (team) {
      const busy = this.opts.teams!.members(team.id).filter(s =>
        ['kiro','cursor'].includes(s.role) && this.store.jobsForSession(s.id).some(j => ['queued','running'].includes(j.status)));
      const limit = agent === 'kiro' ? 5 : 1;
      if (busy.length >= limit) throw new HttpError(409, 'Worker concurrency limit reached. Wait for a worker to finish.');
    }
    if (team) team = this.opts.teams!.get(team.id);
    const last = this.store.getPref(`last_model:${agent}`);
    if (team && agent !== team.executor) throw new HttpError(409, 'Team executor changed');
    const selectedModel = team?.executor === 'cursor' ? team.cursor_model : team?.kiro_model;
    const requested = b.model ?? selectedModel;
    if (requested !== undefined && (typeof requested !== 'string' || !cat.models.some((m) => m.id === requested))) throw new HttpError(400, 'model is not offered by the selected agent');
    if (team && requested !== selectedModel) throw new HttpError(400, 'Use the executor model selected for this team run');
    const model = requested ?? (last && cat.models.some((m) => m.id === last) ? last : cat.defaultModel);
    const child = this.store.createSession({
      project: parent.project,
      agent,
      model,
      title: clip(`From ${NAMES[parent.agent]}: ${b.prompt.trim().replace(/\s+/g, ' ')}`, 120),
      mode: team?.mode ?? parent.mode,
      cwd: parent.cwd,
      worktree_branch: parent.worktree_branch,
      base_branch: parent.base_branch,
    });
    if (team) this.opts.teams!.attach(team.id, child.id, agent);
    const job = this.runner().enqueue(child, b.prompt, false, { delegated: true });
    this.store.addDelegation({ child_session_id: child.id, child_job_id: job.id, parent_session_id: parent.id, parent_job_id: parentJob.id });
    this.store.addEvent(parent.id, parentJob.id, 'tool', {
      id: `delegate-${child.id}`,
      title: `Asked ${NAMES[agent]}: ${clip(b.prompt.trim(), 100)}`,
      status: 'info',
      detail: `Session "${child.title}" (${child.id}). Its approvals appear in that session.`,
      delegate: { session_id: child.id, agent },
    });
    return this.status(child.id, b.wait_seconds, parentJob.id);
  }
  async status(childSessionId: string, waitSeconds: unknown, parentJobId: string) {
    const d = this.store.delegation(childSessionId);
    const parentJob = this.store.getJob(parentJobId)!;
    if (!d || d.parent_session_id !== parentJob.session_id) throw new HttpError(404, 'no such delegated session for this conversation');
    const wait = Math.max(0, Math.min(600, Number(waitSeconds ?? 90) || 0)) * 1000;
    const current = () => this.store.getJob(this.store.delegation(childSessionId)?.child_job_id ?? d.child_job_id)!;
    const done = () => ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(current().status));
    const t0 = Date.now();
    while (!done() && Date.now() - t0 < wait && this.store.getJob(parentJobId)?.status === 'running') await new Promise((r) => setTimeout(r, 500));
    const s = this.store.getSession(childSessionId)!;
    const job = current();
    const reply = this.store
      .eventsAfter(s.id, 0, 20000)
      .filter((e) => e.job_id === job.id && e.type === 'assistant')
      .map((e) => JSON.parse(e.data).text as string)
      .join('');
    return {
      session_id: s.id,
      agent: s.agent,
      status: job.status,
      error: job.error ? redact(job.error) : null,
      pending_approvals: this.store.pendingApprovals(s.id).map((a) => clip(a.title, 120)),
      reply: reply.length > 8000 ? `…${reply.slice(-8000)}` : reply,
    };
  }
}
export function delegateScript(distDir: string) {
  return join(distDir, 'mcp-delegate.js');
}
