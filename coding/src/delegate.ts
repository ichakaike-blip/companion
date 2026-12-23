import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { Store, SessionRow, AgentId } from './db.js';
import type { JobRunner, McpServer } from './jobs.js';
import type { ModelCatalog } from './agents/models.js';
import { HttpError } from './projects.js';
import type { Teams } from './teams.js';
import { clip, redact } from './sanitize.js';

/**
 * "Ask another agent": an Antigravity or Cursor turn gets a small tool server (mcp-delegate.ts) that can start
 * a session for the other agent in the same checkout and read its reply. Each running parent job has its own token;
 * it only works while that job runs. Delegated sessions never get the tool themselves (no chains or loops), use
 * the parent's permission mode, and their approvals show up for the owner like any other session.
 */
const NAMES: Record<AgentId, string> = { antigravity: 'Antigravity', cursor: 'Cursor' };
const ACP: AgentId[] = ['antigravity', 'cursor'];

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
    const others: AgentId[] = team ? ['cursor'] : (Object.keys(NAMES) as AgentId[]).filter((a) => a !== s.agent);
    return [
      {
        name: 'companion',
        command: this.opts.nodePath,
        args: [this.opts.scriptPath],
        env: [
          { name: 'COMPANION_DELEGATE_URL', value: this.opts.baseUrl },
          { name: 'COMPANION_DELEGATE_JOB', value: jobId },
          { name: 'COMPANION_DELEGATE_TOKEN', value: tok.toString('hex') },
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
    if (!Object.hasOwn(NAMES, agent) || agent === parent.agent)
      throw new HttpError(400, `agent must be one of ${(Object.keys(NAMES) as AgentId[]).filter((a) => a !== parent.agent).join(', ')}`);
    if (typeof b?.prompt !== 'string' || !b.prompt.trim()) throw new HttpError(400, 'prompt is required');
    if (b.prompt.length > 20_000) throw new HttpError(413, 'prompt too long');
    let team = this.opts.teams?.forSession(parent.id);
    if (team) {
      if (team.status !== 'working') throw new HttpError(409, 'Team run is stopped');
      if (agent !== 'cursor' || parent.agent !== 'antigravity') throw new HttpError(400, 'Team coordinator delegates implementation only to Cursor');
    }
    const cat = await (team ? this.opts.teams!.profiles.get(agent) : this.catalog.get(agent));
    if (!cat.available) throw new HttpError(503, `${NAMES[agent]} is not available: ${cat.reason ?? 'unknown reason'}`);
    if (this.store.getJob(parentJobId)?.status !== 'running') throw new HttpError(409, 'The asking turn has ended');
    if (team && this.opts.teams!.members(team.id).filter((s) => s.role === 'cursor' && this.store.delegation(s.id)?.parent_job_id === parentJobId).length >= 12)
      throw new HttpError(409, 'Worker task limit reached for this pass');
    if (team) {
      const busy = this.opts.teams!.members(team.id).filter((s) => s.role === 'cursor' && this.store.jobsForSession(s.id).some((j) => ['queued', 'running'].includes(j.status)));
      if (busy.length >= 1) throw new HttpError(409, 'Worker concurrency limit reached. Wait for a worker to finish.');
    }
    if (team) team = this.opts.teams!.get(team.id);
    const last = this.store.getPref(`last_model:${agent}`);
    const selectedModel = team ? team.cursor_model : undefined;
    const requested = b.model ?? selectedModel;
    if (requested !== undefined && (typeof requested !== 'string' || !cat.models.some((m) => m.id === requested)))
      throw new HttpError(400, 'model is not offered by the selected agent');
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
