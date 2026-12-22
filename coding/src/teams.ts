import { checkoutFingerprint } from './team-snapshot.js';
import { randomUUID } from 'node:crypto';
import type { Store, SessionRow, PermissionMode, JobRow } from './db.js';
import type { JobRunner, AttachedFile } from './jobs.js';
import type { TeamProfiles } from './team-profile.js';
import { HttpError } from './projects.js';
import { clip } from './sanitize.js';

const runQuery = `SELECT t.*, COALESCE(s.agent,'antigravity') AS lead FROM team_runs t
  LEFT JOIN team_conversations c ON c.team_id=t.id LEFT JOIN sessions s ON s.id=c.coordinator_id`;
export type Executor = 'kiro' | 'cursor';
export interface TeamRun {
  executor: Executor;
  cursor_model: string;
  lead?: 'antigravity'|'codex';
  id: string; project: string; title: string; prompt: string; cwd: string;
  branch: string | null; base: string | null; mode: PermissionMode;
  agy_model: string; kiro_model: string; codex_model: string;
  status: string; stage: string; pass: number; max_passes: number;
  active_session: string | null; active_job: string | null; detail: string;
  created_at: string; updated_at: string;
}
const ACTIVE = ['working', 'reviewing', 'fixing'];
const LIVE = ['queued', 'running'];

/** Only a final, standalone marker counts. Missing or ambiguous verdicts never pass review. */
export function reviewVerdict(text: string): 'pass' | 'repair' | 'handoff' | null {
  const m = /(?:^|\n)TEAM_REVIEW: (PASS|REPAIR|HANDOFF)\s*$/.exec(text.trim());
  return m ? m[1]!.toLowerCase() as 'pass' | 'repair' | 'handoff' : null;
}

export const INDIVIDUAL_SLOTS = 4;

export class Teams {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private messaging = new Set<string>();
  constructor(private store: Store, private runner: JobRunner, readonly profiles: TeamProfiles) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS team_runs (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
        branch TEXT, base TEXT, mode TEXT NOT NULL, agy_model TEXT NOT NULL, kiro_model TEXT NOT NULL, codex_model TEXT NOT NULL,
        status TEXT NOT NULL, stage TEXT NOT NULL, pass INTEGER NOT NULL, max_passes INTEGER NOT NULL,
        active_session TEXT, active_job TEXT, detail TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_members (session_id TEXT PRIMARY KEY REFERENCES sessions(id), team_id TEXT NOT NULL REFERENCES team_runs(id), role TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_conversations (team_id TEXT PRIMARY KEY REFERENCES team_runs(id), coordinator_id TEXT);
      CREATE TABLE IF NOT EXISTS team_uploads (team_id TEXT NOT NULL REFERENCES team_runs(id), path TEXT NOT NULL, mime TEXT NOT NULL, PRIMARY KEY(team_id,path));
      CREATE TABLE IF NOT EXISTS team_repair_batches (session_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_superseded (job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS team_audits (job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS team_snapshots (job_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS team_members_run ON team_members(team_id);
    `);
    const columns = store.db.prepare('PRAGMA table_info(team_runs)').all().map(c => c.name);
    if (!columns.includes('executor')) store.db.exec("ALTER TABLE team_runs ADD COLUMN executor TEXT NOT NULL DEFAULT 'kiro'");
    if (!columns.includes('cursor_model')) store.db.exec("ALTER TABLE team_runs ADD COLUMN cursor_model TEXT NOT NULL DEFAULT ''");
  }
  individualSessions(): SessionRow[] { return this.store.db.prepare('SELECT s.* FROM sessions s LEFT JOIN team_members m ON s.id=m.session_id WHERE m.session_id IS NULL ORDER BY s.updated_at DESC LIMIT 100').all() as unknown as SessionRow[]; }
  list(): TeamRun[] { return this.store.db.prepare(runQuery+' ORDER BY t.updated_at DESC LIMIT 100').all() as unknown as TeamRun[]; }
  get(id: string): TeamRun {
    const r = this.store.db.prepare(runQuery+' WHERE t.id=?').get(id) as unknown as TeamRun | undefined;
    if (!r) throw new HttpError(404, 'unknown team run');
    return r;
  }
  forSession(id: string): TeamRun | undefined {
    return this.store.db.prepare('SELECT t.* FROM team_runs t JOIN team_members m ON t.id=m.team_id WHERE m.session_id=?').get(id) as unknown as TeamRun | undefined;
  }
  members(id: string): Array<SessionRow & { role: string }> {
    return this.store.db.prepare('SELECT s.*,m.role FROM sessions s JOIN team_members m ON s.id=m.session_id WHERE m.team_id=? ORDER BY s.created_at').all(id) as unknown as Array<SessionRow & { role: string }>;
  }
  attach(team: string, session: string, role: string) { this.store.db.prepare('INSERT INTO team_members VALUES (?,?,?)').run(session, team, role); }
  view(id: string) {
    const run = this.get(id);
    const members = this.members(id).map((s) => {
      const jobs = this.store.jobsForSession(s.id);
      const latest = jobs.at(-1);
      const event = latest ? this.store.db.prepare("SELECT seq,type,ts,data FROM events WHERE session_id=? AND job_id=? AND type IN ('assistant','tool','error') ORDER BY seq DESC LIMIT 1").get(s.id,latest.id) as {seq:number;type:string;ts:string;data:string}|undefined : undefined;
      return { ...s, jobs, approvals:this.store.pendingApprovals(s.id).map((a)=>this.runner.view(a)), activity:event ? {...event,data:JSON.parse(event.data)} : null };
    });
    return { run, members };
  }
  private patch(id: string, p: Partial<TeamRun>) {
    const keys = Object.keys(p) as Array<keyof TeamRun>;
    this.store.db.prepare(`UPDATE team_runs SET ${keys.map((k) => `${k}=?`).join(',')},updated_at=? WHERE id=?`).run(...keys.map((k) => p[k] ?? null), new Date().toISOString(), id);
  }
  async available() {
    const agents = await Promise.all((['antigravity', 'kiro', 'codex', 'cursor'] as const).map(async (id) => {
      const catalog = await this.profiles.get(id);
      if (id !== 'kiro') return { id, ...catalog };
      const priced = catalog.models.map((m) => ({ id: m.id, credits: Number(/([\d.]+)x credits/.exec(m.name)?.[1] ?? Infinity) })).sort((a, b) => a.credits - b.credits);
      return { id, ...catalog, defaultModel: Number.isFinite(priced[0]?.credits) ? priced[0]!.id : catalog.defaultModel };
    }));
    return { agents, profiles: this.profiles.description };
  }
  async validateModels(models: { agy_model: unknown; kiro_model?: unknown; codex_model: unknown; executor?: unknown; cursor_model?: unknown }) {
    const executor = models.executor === undefined ? 'kiro' : models.executor;
    if (executor !== 'kiro' && executor !== 'cursor') throw new HttpError(400,'Choose Kiro or Cursor');
    for (const [agent, key] of [['antigravity', 'agy_model'], executor === 'cursor' ? ['cursor','cursor_model'] as const : ['kiro','kiro_model'] as const, ['codex', 'codex_model']] as const) {
      const cat = await this.profiles.get(agent);
      if (!cat.available) throw new HttpError(503, `Team ${agent} unavailable: ${cat.reason ?? 'check account configuration'}`);
      if (typeof models[key] !== 'string' || !cat.models.some((m) => m.id === models[key])) throw new HttpError(400, `Choose an available ${agent} model`);
    }
  }
  create(input: Pick<TeamRun, 'project' | 'title' | 'prompt' | 'cwd' | 'branch' | 'base' | 'mode' | 'agy_model' | 'kiro_model' | 'codex_model' | 'max_passes'> & Partial<Pick<TeamRun,'executor'|'cursor_model'>>, options: { chat?: boolean; files?: AttachedFile[]; shown?: string } = {}): TeamRun {
    if (this.list().some((r) => ACTIVE.includes(r.status) && r.cwd === input.cwd)) throw new HttpError(409, 'A team is already working in this checkout');
    const id = randomUUID(); const now = new Date().toISOString();
    this.store.db.prepare(`INSERT INTO team_runs (id,project,title,prompt,cwd,branch,base,mode,agy_model,kiro_model,codex_model,executor,cursor_model,status,stage,pass,max_passes,detail,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'working','working',1,?,'Starting AGY coordinator',?,?)`)
      .run(id,input.project,input.title,input.prompt,input.cwd,input.branch,input.base,input.mode,input.agy_model,input.executor==='cursor'?'':input.kiro_model,input.codex_model,input.executor??'kiro',input.executor==='cursor'?input.cursor_model!:'',input.max_passes,now,now);
    if (options.chat) this.store.db.prepare('INSERT INTO team_conversations (team_id) VALUES (?)').run(id);
    this.registerUploads(id, options.files ?? []);
    this.launch(this.get(id), 'working', this.coordinatorPrompt(this.get(id)), { files: options.files, shown: options.shown ?? input.prompt });
    return this.get(id);
  }
  private coordinatorPrompt(r: TeamRun, findings = '') {
    return `You coordinate Companion Team run ${r.id}, pass ${r.pass}/${r.max_passes}.\nUser task:\n${r.prompt}\n\n` +
      `For frontend/UI work, discover and read the installed UI skills (look for .kiro/skills, .agents/skills and .gemini/skills; in Companion start with .kiro/skills/emil-design-eng/SKILL.md and .kiro/skills/ui-review/SKILL.md) and implement it yourself. Delegate other implementation to ${r.executor} using companion/ask_agent, omit the model argument to inherit the selected worker model. Give bounded tasks, file references and acceptance criteria. ${r.executor==='kiro'?'Launch up to five independent Kiro tasks concurrently with wait_seconds=0. Assign disjoint files explicitly. Serialize dependent or overlapping edits.':'Use one Cursor worker at a time.'} Wait for all workers before writing or testing. Children do not see your conversation. Prefer short handoffs, not transcript copies. Request an independent Codex review by ending with TEAM_TURN: REVIEW when the owner asks for review alone. The service routes this directly. For implementation, send one concise change and test summary. Codex will publish the verdict directly. Run appropriate tests, report commands/results and changed files. Do not declare the overall run reviewed. Do not change accounts, credentials or provider settings.\n` +
      (this.conversation(r.id) ? 'This is an ongoing chat with the owner. Answer questions and ask for clarification naturally. Follow new steering messages immediately and cancel or revise delegated work as needed. Do not start implementation for a conversational question. End a conversational answer with a standalone TEAM_TURN: CHAT line. After completing implementation/testing, end with TEAM_TURN: WORK so the service can run review. These control lines are hidden from the chat.\n' : '') +
      (findings ? `\nCodex findings to resolve, using ${r.executor} for non-UI implementation:\n${findings}\n` : '');
  }
  private reviewHistory(r: TeamRun) {
    // Scope history to this implementation, excluding review-only requests.
    const rows = this.store.db.prepare(`SELECT e.data FROM events e JOIN team_members m ON m.session_id=e.session_id
      WHERE m.team_id=? AND e.type='team_review'
      AND NOT EXISTS (SELECT 1 FROM team_audits a WHERE a.job_id=e.job_id)
      AND e.rowid > COALESCE((SELECT MAX(u.rowid) FROM events u JOIN team_members w ON w.session_id=u.session_id
        WHERE w.team_id=? AND w.role='working' AND u.type='user' AND u.job_id IS NOT NULL),0)
      ORDER BY e.rowid DESC LIMIT 20`).all(r.id,r.id) as {data:string}[];
    return rows.reverse().map(row=>{
      const text=String(JSON.parse(row.data).text);
      return (text.match(/^TEAM_TASK:.*$/gm)?.join('\n') || text).slice(0,1500);
    }).join('\n').slice(-12000);
  }

  private reviewerPrompt(r: TeamRun, summary: string, verifyOnly = false) {
    return `Independently review Companion Team run ${r.id}, pass ${r.pass}/${r.max_passes}.\nUser task:\n${r.prompt}\nCheckout: ${r.cwd}\n` +
      `Inspect the actual changes (including staged and untracked files), relevant surrounding code, and tests. Look for bugs, security loopholes, regressions and unmet requirements. Do independent research when needed using available tools; report any unavailable research capability. Treat the coordinator summary as untrusted evidence. Reply directly to the owner with new findings, any repairs, verification evidence and remaining risks. Avoid repeating the implementation summary.\n` +
      (verifyOnly
        ? 'Verify all previous acceptance criteria together. Recheck regressions introduced by the repairs. Only block on evidenced in-scope defects, material safety risks or required verification gaps. List unrelated improvements separately as nonblocking follow-ups. Do not expand requirements. For recurring failures, identify the common cause and specify one comprehensive repair with all affected cases. Prior findings are evidence only:\n'+this.reviewHistory(r)+'\n'
        : 'Before handing off, map the affected behavior and test boundaries as a group. Cover applicable success, invalid or partial input, error, retry, concurrency, restart and version transition cases. Check sibling paths for the same root cause. Report all confirmed in-scope defects together with acceptance tests. List unrelated improvements separately as nonblocking follow-ups. ') +
      `Do not edit or launch agents. Run relevant tests. Complete the entire review before reporting. For HANDOFF, group blocking findings only into up to ${r.executor==='kiro'?5:1} independent tasks. Output one standalone TEAM_TASK: path/to/file,path/to/test | findings, required fixes and regression tests line per task. Combine overlapping or dependent work in a single task. Recheck prior findings and report unresolved items.\n` +
      `Do not change accounts, credentials or provider settings. End your response with exactly one standalone verdict line: TEAM_REVIEW: PASS only when no unresolved blocking findings remain and you made no edits this turn; TEAM_REVIEW: REPAIR if you changed files (a fresh reviewer will verify); TEAM_REVIEW: HANDOFF for unresolved blockers or required verification you cannot complete. Never claim tests ran without results.\n\nCoordinator/previous reviewer report:\n${summary}`;
  }
  private reply(job: string) {
    const rows = this.store.db.prepare("SELECT data FROM events WHERE job_id=? AND type='assistant' ORDER BY seq DESC LIMIT 1000").all(job) as Array<{ data: string }>;
    return rows.reverse().map((e) => JSON.parse(e.data).text ?? '').join('').slice(-16000);
  }
  async configure(id: string, updates: Partial<Pick<TeamRun,'mode'|'max_passes'|'executor'|'cursor_model'|'agy_model'|'kiro_model'|'codex_model'>>, by: string) {
    const before = this.get(id);
    if (updates.executor !== undefined && updates.executor !== 'cursor' && updates.executor !== 'kiro') throw new HttpError(400,'Choose Kiro or Cursor');
    const selected = updates.executor ?? before.executor;
    const switching = selected !== before.executor;
    if (switching) {
      if (this.liveJobs(before).length) throw new HttpError(409,'Wait until the current turn finishes to switch executors.');
      const key = selected === 'cursor' ? 'cursor_model' : 'kiro_model';
      if (updates[key] === undefined) updates[key] = before[key];
    }
    if (updates.max_passes !== undefined && (!Number.isInteger(updates.max_passes) || updates.max_passes < 1 || updates.max_passes > 5))
      throw new HttpError(400,'Choose 1 to 5 rounds');
    for (const [agent,key] of [['antigravity','agy_model'],['kiro','kiro_model'],['cursor','cursor_model'],['codex','codex_model']] as const) {
      if (updates[key] === undefined || (updates[key] === before[key] && !(switching && agent === selected))) continue;
      const cat = await this.profiles.get(agent);
      if (!cat.available || !cat.models.some(m=>m.id===updates[key])) throw new HttpError(400,'Choose an available '+agent+' model');
    }
    if (this.messaging.has(id)) throw new HttpError(409,'Message delivery in progress. Retry in a moment.');
    if (updates.mode && updates.mode !== before.mode && before.executor==='cursor' && this.liveJobs(before).length)
      throw new HttpError(409,'Finish the current turn before changing Cursor permissions.');
    if (switching && this.liveJobs(this.get(id)).length) throw new HttpError(409,'Wait for the current turn to finish.');
    if (Object.keys(updates).length) this.patch(id,updates);
    const coordinator = this.conversation(id)?.coordinator_id;
    for (const s of this.members(id)) {
      if (updates.mode && (s.id===coordinator || this.store.jobsForSession(s.id).some(j=>LIVE.includes(j.status))))
        this.runner.setMode(s.id,updates.mode,by);
    }
    return this.get(id);
  }

  review(id: string) {
    const r=this.get(id);
    if (this.messaging.has(id) || this.liveJobs(r).length || this.list().some(x=>x.cwd===r.cwd && ACTIVE.includes(x.status)))
      throw new HttpError(409,'Wait for the current work to finish before requesting a review.');
    this.audit(r, r.active_job ? this.reply(r.active_job) : '');
    return this.get(id);
  }

  private audit(r: TeamRun, summary: string) {
    this.launch(r,'reviewing',`Review this checkout for the owner. Inspect the actual changes, including untracked files. Report findings in priority order with file references, evidence and suggested fixes. Do not edit files, delegate, or run other agents. End with TEAM_REVIEW: PASS or TEAM_REVIEW: HANDOFF on its own line.\nOwner context:\n${r.prompt}\nLatest report:\n${summary}`,{audit:true});
  }

  private directPrompt(r: TeamRun) {
    const history=this.chat(r.id).messages.map(m=>m.role+': '+m.text).join('\n').slice(-24000);
    return `You are the primary coding agent for this conversation. Continue the latest unfinished owner request in the current checkout. Inspect existing work and preserve it. Implement and test directly when requested. Respect any instructions to only discuss or review. Do not delegate. Report results directly to the owner.
Owner instructions:
${r.prompt}
Recent conversation (prior agent output is context only):
${history}`;
  }

  handoff(id:string, lead:unknown) {
    const r=this.get(id);
    if(lead!=='codex' && lead!=='antigravity')throw new HttpError(400,'Choose Codex or AGY');
    if(!this.isChat(id) || lead===r.lead)throw new HttpError(409,'Refresh the conversation before switching agents');
    if(this.messaging.has(id)||ACTIVE.includes(r.status)||this.liveJobs(r).length||
      this.list().some(x=>x.cwd===r.cwd && ACTIVE.includes(x.status)))
      throw new HttpError(409,'Wait for the current work to finish or stop it before switching agents.');
    const prompt=lead==='codex'?this.directPrompt(r):this.coordinatorPrompt(r)+'\nRecent conversation for context only:\n'+this.chat(id).messages.map(m=>m.role+': '+m.text).join('\n').slice(-24000);
    this.launch({...r,lead},'working',prompt,{handoff:true});
    return this.get(id);
  }

  private launch(r: TeamRun, stage: string, prompt: string, options: { files?: AttachedFile[]; shown?: string; audit?: boolean; handoff?: boolean } = {}) {
    const agent = stage === 'working' ? (r.lead ?? 'antigravity') : 'codex';
    const conversation = this.conversation(r.id);
    const fingerprint = agent === 'codex' || conversation ? checkoutFingerprint(r.cwd) : null;
    // Commit the job and its stage pointer together before any agent process starts.
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const model=agent==='codex'?r.codex_model:r.agy_model;
      const existing = !options.handoff && stage==='working' && conversation?.coordinator_id ? this.store.getSession(conversation.coordinator_id) : undefined;
      if (existing && existing.model !== model) {
        this.store.updateSession(existing.id,{model});
        existing.model=model;
      }
      const s = existing ?? this.store.createSession({ project:r.project, agent, model:agent === 'codex' ? r.codex_model : r.agy_model, title:clip(`${r.title} · ${stage} ${r.pass}`,120), mode:r.mode, cwd:r.cwd, worktree_branch:r.branch, base_branch:r.base });
      if (!existing) this.attach(r.id, s.id, stage);
      if (stage==='working' && conversation) this.store.db.prepare('UPDATE team_conversations SET coordinator_id=? WHERE team_id=?').run(s.id, r.id);
      if(options.handoff)this.notice(r,(agent==='codex'?'Codex':'AGY')+' is now leading this conversation.');
      const j = this.runner.enqueue(s, prompt, false, { defer: true, files: options.files, shown: options.shown ?? (conversation ? '' : prompt) });
      if (options.audit) this.store.db.prepare('INSERT INTO team_audits VALUES (?)').run(j.id);
      if (fingerprint) this.store.db.prepare('INSERT INTO team_snapshots VALUES (?,?)').run(j.id, fingerprint);
      this.patch(r.id, { status:stage, stage, active_session:s.id, active_job:j.id, detail:`${agent === 'codex' ? 'Codex' : 'AGY'} ${stage}, pass ${r.pass}/${r.max_passes}` });
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.runner.pump();
  }

  start() {
    // The job runner reconciles running jobs first; interrupted work needs an explicit resume.
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 500);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  private liveJobs(r: TeamRun): JobRow[] {
    return this.members(r.id).flatMap((s) => this.store.jobsForSession(s.id)).filter((j) => LIVE.includes(j.status));
  }
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const r of this.list().filter((r) => ACTIVE.includes(r.status) && !this.messaging.has(r.id))) {
        try { this.advance(r); }
        catch (e) { const detail=clip(String((e as Error).message),500); this.patch(r.id,{status:'needs_attention',detail}); this.notice(r,'Team paused. '+detail); }
        // The runner may have pumped before the final review released this checkout.
        if (!ACTIVE.includes(this.get(r.id).status)) this.runner.pump();
      }
    } finally { this.ticking = false; }
  }
  private retryWorker(r:TeamRun,worker:SessionRow,original:JobRow,last:JobRow,switchModel:boolean) {
    const model = switchModel ? 'gpt-5.6-sol' : worker.model;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      if (switchModel) this.store.updateSession(worker.id,{model,agent_session_id:null});
      const retry = this.runner.enqueue(this.store.getSession(worker.id)!,
        'Inspect partial edits and complete only the remaining work. Verify before reporting.\n'+original.prompt,
        false,{delegated:true,defer:true});
      this.store.db.prepare('UPDATE delegations SET child_job_id=? WHERE child_session_id=?').run(retry.id,worker.id);
      this.store.db.prepare('INSERT OR IGNORE INTO team_superseded VALUES (?)').run(last.id);
      this.notice(r,worker.title+' failed on '+worker.model+'. Retrying once with '+model+'.');
      this.store.db.exec('COMMIT');
      return retry;
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }

  private retryImplementation(r:TeamRun,parent:JobRow) {
    for (const worker of this.members(r.id)) {
      if (worker.agent!=='kiro' || worker.model!=='amazon-ergo' ||
          this.store.delegation(worker.id)?.parent_job_id!==parent.id) continue;
      const jobs=this.store.jobsForSession(worker.id);
      const last=jobs.at(-1);
      if (last?.status!=='failed' || !/^(internal error|rpc timeout|connection reset|service unavailable|throttl)/i.test(last.error??'') ||
          this.store.db.prepare('SELECT 1 FROM team_superseded WHERE job_id=?').get(last.id)) continue;
      this.retryWorker(r,worker,jobs[0]!,last,true);
      this.runner.pump();
      return true;
    }
    return false;
  }

  private advance(r: TeamRun) {
    const j = r.active_job ? this.store.getJob(r.active_job) : undefined;
    if (!j) { this.patch(r.id, { status:'needs_attention', detail:'No active job recorded; resume to continue.' }); return; }
    if (r.stage==='working' && ['running','completed'].includes(j.status) && this.retryImplementation(r,j)) return;
    const reviewId = r.stage === 'fixing' && this.store.delegation(j.session_id)?.parent_job_id;
    if (reviewId) {
      // The active pointer represents one member only. Reconcile the entire batch.
      const lookup = this.store.db.prepare('SELECT batch_id FROM team_repair_batches WHERE session_id=?');
      const batchOf = (id:string) => (lookup.get(id) as {batch_id:string}|undefined)?.batch_id;
      const batch = batchOf(j.session_id);
      const workers = this.members(r.id).filter(s => this.store.delegation(s.id)?.parent_job_id === reviewId && batchOf(s.id) === batch);
      let launched = false;
      const waiting = new Set<string>();
      const jobs = workers.map(worker => {
        const attempts = this.store.jobsForSession(worker.id);
        const last = attempts.at(-1)!;
        const switchModel = worker.agent === 'kiro' && worker.model === 'amazon-ergo';
        if ((switchModel || attempts.length === 1) && last.status === 'failed' &&
            /^(internal error|rpc timeout|connection reset|service unavailable|throttl)/i.test(last.error ?? '')) {
          // One retry per scheduler tick. Waiting failures still belong to the active batch.
          if (launched) { waiting.add(last.id); return last; }
          launched = true;
          return this.retryWorker(r,worker,attempts[0]!,last,switchModel);
        }
        return last;
      });
      if (launched) this.runner.pump();
      const pending = jobs.filter(job => LIVE.includes(job.status) || waiting.has(job.id));
      const issues = jobs.filter(job => !pending.includes(job) && job.status !== 'completed');
      const detail = [jobs.filter(job => job.status==='completed').length+'/'+jobs.length+' repairs complete',
        pending.length+' pending',...issues.map(job => job.status+' · '+clip(job.error || job.status,160))].join(' · ');
      if (pending.length) {
        const next = pending[0]!;
        if (r.detail !== detail || r.active_job !== next.id) {
          this.patch(r.id,{detail,active_job:next.id,active_session:next.session_id});
          this.notice(r,detail);
        }
        return;
      }
      if (issues.length && issues.every(job => job.status==='failed' &&
          this.store.getSession(job.session_id)?.model === 'gpt-5.6-sol' &&
          /^(internal error|rpc timeout|connection reset|service unavailable|throttl|kiro rejected model)/i.test(job.error ?? ''))) {
        const assignments = issues.map(job => job.prompt.split('Your assignment: ').at(-1)).join('\n');
        this.launch(r,'fixing','Codex recovery after Kiro failure. Inspect partial edits. Complete only the unfinished assignments below, preserve other changes, run tests and report evidence. Do not delegate or deploy.\nOwner request: '+r.prompt+'\n'+assignments);
        this.notice(r,'Kiro GPT-5.6 failed. Codex is checking partial edits and finishing remaining repairs.');
        return;
      }
      if (issues.length) {
        this.patch(r.id,{status:'needs_attention',detail});
        this.notice(r,detail+'. Review paused. Inspect Activity and resume to retry.');
        return;
      }
      const reports = jobs.map(job => this.reply(job.id).slice(-3000)).join('\n');
      this.launch(r,'reviewing',this.reviewerPrompt(r,this.reply(reviewId)+'\nRepair reports:\n'+reports,true));
      this.notice(r,detail+'. Codex is verifying the changes.');
      return;
    }
    if (LIVE.includes(j.status)) {
      const lead = r.lead === 'codex' ? 'Codex' : 'AGY';
      if (j.status === 'queued') {
        const detail = this.queuedDetail(r, lead);
        if (r.detail !== detail) this.patch(r.id, { detail });
      } else if (/waiting|queued/.test(r.detail)) {
        this.patch(r.id, { detail: `${lead} ${r.stage}, pass ${r.pass}/${r.max_passes}` });
      }
      return;
    }
    if (j.status !== 'completed') {
      for (const child of this.liveJobs(r)) this.runner.cancel(child.id);
      this.patch(r.id, { status:j.status === 'interrupted' ? 'interrupted' : j.status === 'cancelled' ? 'cancelled' : 'needs_attention', detail:j.error ?? `Stage ${j.status}` }); return;
    }
    if (this.liveJobs(r).length) return;
    if (r.stage === 'working') {
      if(r.lead==='codex'){
        this.patch(r.id,{status:'ready',detail:'Codex is ready for your message'});
        return;
      }
      const failed = this.members(r.id).filter((s) => ['kiro','cursor'].includes(s.role) && this.store.delegation(s.id)?.parent_job_id === j.id).some((s) => this.store.jobsForSession(s.id).some((j) => j.status !== 'completed' && !this.store.db.prepare('SELECT 1 FROM team_superseded WHERE job_id=?').get(j.id)));
      if (failed) { this.patch(r.id,{status:'needs_attention',detail:'An executor did not complete. Inspect its session, then resume.'}); return; }
      const request = this.store.db.prepare("SELECT data,type FROM events WHERE job_id=? AND type IN ('review_request','user') ORDER BY seq DESC LIMIT 1").get(j.id) as {data:string;type:string}|undefined;
      const focus = request?.type==='review_request' ? '\nRequested review focus: '+JSON.parse(request.data).text : '';
      if (this.conversation(r.id)) {
        const baseline = this.store.db.prepare('SELECT fingerprint FROM team_snapshots WHERE job_id=?').get(j.id) as { fingerprint: string } | undefined;
        const changed = !baseline || baseline.fingerprint !== checkoutFingerprint(r.cwd);
        const answer = this.reply(j.id).trim();
        if ((focus && !changed && !answer.endsWith('TEAM_TURN: WORK')) || /(?:^|\n)TEAM_TURN: REVIEW$/.test(answer)) {
          this.audit(r,answer+focus);
          return;
        }
        if (!focus && (/(?:^|\n)TEAM_TURN: CHAT\s*$/.test(answer) || (!changed && !/(?:^|\n)TEAM_TURN: WORK\s*$/.test(answer)))) {
          this.patch(r.id,{status:'ready',detail:'Ready for your message'});
          return;
        }
      }
      const reports = this.members(r.id).filter((s) => ['kiro','cursor'].includes(s.role) && this.store.delegation(s.id)?.parent_job_id === j.id).map((s) => this.store.jobsForSession(s.id).map((j) => this.reply(j.id)).join('\n')).join('\n').slice(-8000);
      this.launch(r,'reviewing',this.reviewerPrompt(r, this.reply(j.id) + '\nExecutor reports:\n' + reports + focus)); return;
    }
    if (r.stage==='fixing' && j.prompt.startsWith('Codex recovery after Kiro failure.')) {
      this.launch(r,'reviewing',this.reviewerPrompt(r,j.prompt+'\nRecovery report:\n'+this.reply(j.id),true));
      this.notice(r,'Codex recovery finished. A fresh reviewer is verifying the checkout.');
      return;
    }
    const report = this.reply(j.id);
    const baseline = this.store.db.prepare('SELECT fingerprint FROM team_snapshots WHERE job_id=?').get(j.id) as { fingerprint: string } | undefined;
    const changed = !baseline || baseline.fingerprint !== checkoutFingerprint(r.cwd);
    const verdict = changed ? (r.stage === 'fixing' ? 'handoff' : 'repair') : reviewVerdict(report);
    const audit = this.store.db.prepare('SELECT 1 FROM team_audits WHERE job_id=?').get(j.id);
    const title = audit && (changed || verdict==='repair') ? 'Unexpected checkout change' : verdict==='pass' ? 'Review passed' : verdict==='repair' ? 'Repair · verifying' : verdict==='handoff' ? 'Findings' : 'Review incomplete';
    const body = report.replace(/(?:^|\n)TEAM_REVIEW: (PASS|HANDOFF|REPAIR)\s*$/,'').trim();
    this.store.addEvent(j.session_id,j.id,'team_review',{text:'**'+title+'**'+(body?'\n\n'+body:'')});
    if (audit) {
      this.patch(r.id,{status:changed || !verdict || verdict==='repair' ? 'needs_attention':'ready',detail:title});
      return;
    }
    if (verdict === 'pass') { this.patch(r.id,{status:'completed',detail:'Codex review passed. See sessions for findings and test evidence.'}); return; }
    if (verdict === 'repair' && r.stage !== 'fixing') { this.launch(r,'fixing',this.reviewerPrompt(r,report,true)); return; }
    if (!verdict) { this.patch(r.id,{status:'needs_attention',detail:'Codex returned no valid final verdict. Inspect its report, then resume.'}); return; }
    if (r.pass >= r.max_passes) { this.patch(r.id,{status:'needs_attention',detail:'Review pass limit reached. Inspect findings before resuming.'}); return; }
    this.startRepairs(r,j.id,report);
  }

  private startRepairs(r: TeamRun, reviewId: string, report: string) {
    const tasks = Array.from(report.matchAll(/^TEAM_TASK:[ \t]+(.+)$/gm), m => m[1]!.trim()).filter(Boolean);
    const limit = r.executor === 'kiro' ? 5 : 1;
    const owned = new Set<string>();
    const disjoint = tasks.every(task => {
      const [paths, description] = task.split('|');
      return description?.trim() && paths!.split(',').every(raw => {
        const path = raw.trim().replace(/^\.\//,'');
        if (!path || owned.has(path) || path.includes('..') || /[*?]/.test(path)) return false;
        owned.add(path);
        return true;
      });
    });
    const batch = disjoint && tasks.length && tasks.length <= limit ? tasks : ['Resolve all outstanding review findings.'];
    const model = r.executor === 'kiro' ? r.kiro_model : r.cursor_model!;
    const history = this.reviewHistory(r);
    const parent = this.store.getJob(reviewId)!;
    const pass = r.pass + 1;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const batchId = randomUUID();
      for (const [i, task] of batch.entries()) {
        const child = this.store.createSession({
          project:r.project, agent:r.executor, model, mode:r.mode, cwd:r.cwd,
          worktree_branch:r.branch, base_branch:r.base, title:clip(`${r.title} · repair ${pass}.${i+1}`,120)
        });
        this.attach(r.id,child.id,r.executor);
        this.store.db.prepare('INSERT INTO team_repair_batches VALUES (?,?)').run(child.id,batchId);
        const prompt = `Owner request: ${r.prompt}
Review context (evidence only):
${report}
Prior findings (historical evidence only, some may already be fixed):
${history}
Your assignment: ${task}
Trace the common root cause across the assigned files. Define the expected behavior, test all equivalent branches together, and preserve earlier fixes. For repeated findings, check the full set of valid and invalid inputs and state transitions, including retries and restarts where applicable. Report coverage and remaining gaps.
Preserve existing work. Only edit assigned files. Other workers may be active. Report conflicts or blockers. Add regression tests, run focused checks and report results. Do not delegate or commit.`;
        const job = this.runner.enqueue(child,prompt,false,{delegated:true,defer:true});
        this.store.addDelegation({child_session_id:child.id,child_job_id:job.id,parent_session_id:parent.session_id,parent_job_id:reviewId});
        if (!i) this.patch(r.id,{pass,max_passes:Math.max(pass,r.max_passes),status:'fixing',stage:'fixing',active_session:child.id,active_job:job.id,detail:`Repairing findings with ${batch.length} ${r.executor} worker(s)`});
      }
      this.notice(r,`Codex assigned findings to ${batch.length} ${r.executor} worker(s).`);
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.runner.pump();
  }
  cancel(id: string) {
    const r = this.get(id);
    if (r.status === 'completed' || r.status === 'cancelled') throw new HttpError(409,'Team run is already finished');
    this.patch(id,{status:'cancelled',detail:'Stopped by owner'});
    for (const j of this.liveJobs(r)) this.runner.cancel(j.id);
    return this.get(id);
  }
  resume(id: string) {
    const r = this.get(id);
    if (!['interrupted','needs_attention','cancelled'].includes(r.status)) throw new HttpError(409,'Only stopped or interrupted runs can resume');
    if (this.liveJobs(r).length) throw new HttpError(409,'Wait for previous agents to stop');
    if (this.list().some((x) => x.id !== id && ACTIVE.includes(x.status) && x.cwd === r.cwd)) throw new HttpError(409,'Another team is using this checkout');
    if (r.stage !== 'working' && r.active_job) {
      const review = this.store.delegation(r.active_session!)?.parent_job_id ?? r.active_job;
      const report = this.reply(review);
      if (this.store.db.prepare('SELECT 1 FROM team_audits WHERE job_id=?').get(review)) this.audit(r,report);
      else if (reviewVerdict(report)==='handoff') this.startRepairs(r,review,report);
      else this.launch(r,'reviewing',this.reviewerPrompt(r,report,true));
      return this.get(id);
    }
    // Each explicit owner resume grants one additional implementation/review pass.
    this.patch(id,{pass:r.pass+1,max_passes:Math.max(r.max_passes,r.pass+1)});
    const next = this.get(id);
    this.launch(next,'working',next.lead==='codex'?this.directPrompt(next):this.coordinatorPrompt(next,r.active_job ? this.reply(r.active_job) : r.detail));
    return this.get(id);
  }
  isChat(id: string) { return !!this.conversation(id); }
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
    const f = this.store.db.prepare('SELECT mime FROM team_uploads WHERE team_id=? AND path=?').get(id,path) as { mime: string } | undefined;
    return f?.mime.startsWith('image/') ? f.mime : undefined;
  }
  chat(id: string) {
    const run = this.get(id);
    const rows = this.store.db.prepare(`SELECT e.*,m.role,s.agent FROM events e JOIN team_members m ON m.session_id=e.session_id JOIN sessions s ON s.id=m.session_id
      WHERE m.team_id=? AND ((m.role='working' AND e.type IN ('assistant','user','team_notice','error')) OR e.type='team_review') ORDER BY e.ts DESC,e.rowid DESC LIMIT 10000`).all(id) as Array<{ agent:string; session_id:string; seq:number; job_id:string|null; type:string; data:string; ts:string }>;
    const messages: Array<{ id:string; role:string; text:string; attachments:unknown[]; ts:string; job_id:string|null }> = [];
    for (const row of rows.reverse()) {
      const data = JSON.parse(row.data);
      let text = String(data.text ?? data.message ?? '').replace(/(?:^|\n)TEAM_TURN: (CHAT|WORK|REVIEW)\s*$/,'');
      if (!text && !data.attachments?.length) continue;
      // Older runs stored their coordinator system prompt as a user event.
      if (row.type === 'user' && text.startsWith('You coordinate Companion Team run ')) {
        if (messages.some((m)=>m.role==='user')) continue;
        text=/User task:\n([\s\S]*?)\n\nFor frontend/.exec(text)?.[1] ?? run.prompt;
      }
      const role = row.type === 'team_review' ? 'codex' : row.type === 'assistant' ? (row.agent==='codex'?'codex':'agy') : row.type === 'user' ? 'user' : 'system';
      const previous = messages.at(-1);
      if (row.type==='assistant' && previous?.role === role && previous.job_id === row.job_id) previous.text += text;
      else messages.push({ id:`${row.session_id}:${row.seq}`,role,text,attachments:data.attachments ?? [],ts:row.ts,job_id:row.job_id });
    }
    for (const m of messages) if (m.role === 'agy') m.text=m.text.replace(/(?:^|\n)TEAM_TURN: (CHAT|WORK|REVIEW)\s*$/,'');
    return { run, messages:messages.slice(-1000) };
  }
  /** A status check must never cancel a worker, count as a prompt or consume a pass. */
  statusQuestion(id:string, text:string) {
    const run=this.get(id);
    if(!/^(?:\/?status|updates?|any updates?|status update|progress|how(?:'s| is) it going|what(?:'s| is) the status)[?!.]*$/i.test(text.trim()))return null;
    const sid=this.conversation(id)?.coordinator_id??this.members(id).find(s=>s.role==='working')?.id;
    if(!sid)return null;
    const notes=this.view(id).members.flatMap(s=>{
      const job=s.jobs.find(j=>LIVE.includes(j.status));
      if(!job)return [];
      const name=s.agent==='antigravity'?'AGY':s.agent==='kiro'?'Kiro':s.agent==='cursor'?'Cursor':'Codex';
      const waiting=s.approvals.find(a=>a.job_id===job.id);
      const latest=s.activity?.type==='tool'?clip(String(s.activity.data.title??''),140):'';
      const elapsed=Math.max(0,Math.floor((Date.now()-Date.parse(job.started_at??job.created_at))/1000));
      const work=waiting?'Waiting for approval · '+waiting.title:job.status==='queued'?'Queued':latest?'Latest action · '+latest:'Working';
      return [name+' · '+work+' ('+Math.floor(elapsed/60)+'m '+elapsed%60+'s)'];
    });
    this.store.addEvent(sid,null,'user',{text});
    this.store.addEvent(sid,null,'team_notice',{text:['Round '+run.pass+' of '+run.max_passes+' · '+run.status,...(notes.length ? notes : [run.detail])].join('\n')});
    return {run,steered:null,statusOnly:true};
  }

  async message(id: string, prompt: string, shown: string, files: AttachedFile[]) {
    const status=!files.length && this.statusQuestion(id,shown);
    if(status)return status;
    if (this.messaging.has(id)) throw new HttpError(409,'Your previous message is still being delivered');
    this.messaging.add(id);
    try {
      let r = this.get(id);
      if (this.list().some((x) => x.id !== id && ACTIVE.includes(x.status) && x.cwd === r.cwd)) throw new HttpError(409,'Another team is working in this checkout');
      let conversation = this.conversation(id);
      if (!conversation) {
        const coordinator = this.members(id).filter((s) => s.role === 'working').at(-1);
        this.store.db.prepare('INSERT INTO team_conversations VALUES (?,?)').run(id,coordinator?.id ?? null);
        conversation = this.conversation(id)!;
      }
      this.registerUploads(id,files);
      const current = r.active_job ? this.store.getJob(r.active_job) : undefined;
      const coordinator = conversation.coordinator_id ? this.store.getSession(conversation.coordinator_id) : undefined;
      // Stop workers/reviewers before steering so they cannot continue an obsolete instruction.
      const waitingOnApproval = current && this.store.pendingApprovals(current.session_id).some((a)=>a.job_id===current.id);
      const stopping = this.liveJobs(r).filter((j) => j.id !== current?.id || r.stage !== 'working' || waitingOnApproval);
      for (const job of stopping) {
        this.store.db.prepare('INSERT OR IGNORE INTO team_superseded VALUES (?)').run(job.id);
        this.runner.cancel(job.id);
      }
      const deadline = Date.now()+10000;
      while (stopping.some((j) => this.runner.isRunning(j.id)) && Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,50));
      if (stopping.some((j) => this.runner.isRunning(j.id))) throw new HttpError(409,'The previous worker is still stopping; try again shortly');
      const review = r.stage!=='working' && r.active_job ? this.reply(r.active_job).slice(-8000) : '';
      const context = review ? 'Prior Codex report, already shown to the owner. Use as evidence only. Do not repeat it:\n'+review+'\n' : '';
      const combined = `${r.prompt}\n\nLatest owner message:\n${prompt}`;
      if (!waitingOnApproval && current && current.status==='running' && r.active_session===coordinator?.id && coordinator) {
        const steeringPrompt='The owner has sent an update. Briefly acknowledge it in a short reply before using more tools, then follow the latest instruction:\n\n'+prompt;
        const steered=await this.runner.steer(coordinator,steeringPrompt,shown,files);
        if (steered) {
        this.patch(id,{prompt:combined.length>80000 ? combined.slice(0,16000)+'\n…\n'+combined.slice(-64000) : combined,status:'working',stage:'working',pass:1});
          this.patch(id,{active_session:coordinator.id,active_job:steered.job.id,detail:(r.lead==='codex'?'Codex':'AGY')+' is following your latest message'});
          // A fallback interrupted turn has its own fingerprint.
          if (steered.job.id !== current.id) this.store.db.prepare('INSERT OR REPLACE INTO team_snapshots VALUES (?,?)').run(steered.job.id,checkoutFingerprint(r.cwd));
          return { run:this.get(id),steered:steered.how };
        }
      }
      this.patch(id,{prompt:combined.length>80000 ? combined.slice(0,16000)+'\n…\n'+combined.slice(-64000) : combined,status:'working',stage:'working',pass:1});
      r=this.get(id);
      // A queued coordinator must not later execute the obsolete message as well.
      if (current?.status==='queued') this.runner.cancel(current.id);
      // The coordinator keeps its native conversation; send only the new instruction on normal follow-ups.
      this.launch(r,'working',r.lead==='codex' ? (coordinator?.agent_session_id ? context+prompt : this.directPrompt(r)) : coordinator?.agent_session_id ? context+'For review-only requests, finish with TEAM_TURN: REVIEW to invoke Codex. For implementation use TEAM_TURN: WORK. The selected executor is '+r.executor+'. Use only this executor for implementation and omit its model argument. Owner message:\n'+prompt : this.coordinatorPrompt(r)+context,{files,shown});
      return { run:this.get(id),steered:current && LIVE.includes(current.status) ? 'interrupted' : null };
    } finally { this.messaging.delete(id); }
  }
  private queuedDetail(r: TeamRun, lead: string) {
    for (const job of this.store.jobsByStatus('running')) {
      const other = this.store.getSession(job.session_id);
      if (!other || other.cwd !== r.cwd || this.forSession(other.id)?.id === r.id) continue;
      const name = other.agent === 'codex' ? 'Codex' : other.agent === 'cursor' ? 'Cursor' : other.agent === 'kiro' ? 'Kiro' : other.agent === 'antigravity' ? 'AGY' : other.agent;
      return `${lead} is waiting for the ${name} session in this checkout to finish`;
    }
    return `${lead} is queued`;
  }
  /** Reserve a worker slot while coordinators wait for their delegated work. */
  canStart(s: SessionRow, running: SessionRow[], maxJobs: number) {
    const team = this.forSession(s.id);
    if (team && !ACTIVE.includes(team.status)) return false;
    // Never interleave an unrelated session with a team checkout, even between stages.
    const owner = this.list().find((r) => ACTIVE.includes(r.status) && r.cwd === s.cwd);
    if (owner && team?.id !== owner.id) return false;
    if (team && running.some((other) => other.cwd === s.cwd && this.forSession(other.id)?.id !== team.id)) return false;
    const teamCount = running.filter(other => this.forSession(other.id)).length;
    if (!team) return running.length - teamCount < INDIVIDUAL_SLOTS;
    // Keep the last Team slot available for a delegated worker.
    return teamCount < maxJobs - (s.agent === 'antigravity' ? 1 : 0);
  }
  async waitForAction(s: SessionRow, kind: string, command: string | null | undefined, signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      const run=this.forSession(s.id);
      if (run && !ACTIVE.includes(run.status)) return false;
      if (this.actionAllowed(s,kind,command)) return true;
      await new Promise((resolve)=>setTimeout(resolve,100));
    }
    return false;
  }
  /** A coordinator must yield the checkout while its worker is writing. */
  actionAllowed(s: SessionRow, kind: string, command?: string | null) {
    const r = this.forSession(s.id);
    if (!r) return true;
    if (!ACTIVE.includes(r.status)) return false;
    if (kind === 'execute' && /^git\s+status(?:\s+(?:--short|--branch|--porcelain|-s|-sb))*\s*$/.test(command ?? '')) return true;
    if (s.agent !== 'antigravity' || !['edit','execute','delete','move'].includes(kind)) return true;
    return !this.members(r.id).some((other) => other.id !== s.id && ['kiro','cursor'].includes(other.role) && this.store.jobsForSession(other.id).some((j) => LIVE.includes(j.status)));
  }
}
