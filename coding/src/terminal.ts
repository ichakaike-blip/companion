import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, openSync, readSync, closeSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Store, SessionRow } from './db.js';
import type { JobRunner } from './jobs.js';
import { isHighRisk } from './agents/policy.js';
import { terminalScope } from './grants.js';
import { BUILD_CMD } from './agents/types.js';
import { childEnv, clip, redact } from './sanitize.js';
import { HttpError } from './projects.js';

const MAX_TAIL = 64 * 1024;

/**
 * Session-scoped command console. Each command is shown to the owner as an approval first and only runs
 * after an explicit approve, or when an earlier "Always approve" in this session covers exactly that command. Output is appended to a private per-session log (survives disconnects and
 * restarts) and streamed as `terminal` events. Not a PTY: no interactive programs.
 */
export class Terminal {
  private active = new Map<string, { proc?: ChildProcess; approvalId: string; ctrl: AbortController }>();
  private dir: string;

  constructor(
    private store: Store,
    private runner: JobRunner,
    stateDir: string,
    private agentPath: string,
    private assertCwd: (cwd: string) => string,
    private timeoutMs = 15 * 60_000,
  ) {
    this.dir = join(stateDir, 'terminal');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Commands that were running when the service stopped did not finish here.
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.log')) continue;
      const sid = f.slice(0, -4);
      if (this.store.getPref(`terminal_running:${sid}`) === '1') {
        appendFileSync(join(this.dir, f), '\n[interrupted: the coding service restarted]\n', { mode: 0o600 });
        this.store.setPref(`terminal_running:${sid}`, '0');
      }
    }
  }

  private logPath(sid: string) {
    if (!/^[0-9a-f-]{36}$/.test(sid)) throw new HttpError(400, 'bad session');
    return join(this.dir, `${sid}.log`);
  }

  output(s: SessionRow): { output: string; available: boolean; reason?: string; running: boolean } {
    let available = true;
    let reason: string | undefined;
    try {
      this.assertCwd(s.cwd);
    } catch (e) {
      available = false;
      reason = (e as Error).message;
    }
    let output = '';
    try {
      const p = this.logPath(s.id);
      const size = statSync(p).size;
      const start = Math.max(0, size - MAX_TAIL);
      const fd = openSync(p, 'r');
      const b = Buffer.alloc(size - start);
      readSync(fd, b, 0, b.length, start);
      closeSync(fd);
      output = b.toString('utf8');
    } catch {}
    return { output: redact(output), available, reason: reason ?? (available ? 'Commands run in the session folder after you approve each one. Not interactive.' : undefined), running: this.active.has(s.id) };
  }

  /** Queues a command behind an approval. Returns the pending approval. */
  submit(s: SessionRow, command: unknown) {
    if (typeof command !== 'string' || !command.trim()) throw new HttpError(400, 'command is required');
    if (command.length > 2000 || command.includes('\0')) throw new HttpError(400, 'command too long or invalid');
    if (this.active.has(s.id)) throw new HttpError(409, 'a terminal command is already waiting or running in this session');
    const cwd = this.assertCwd(s.cwd);
    const ref = `terminal:${randomUUID()}`;
    const ctrl = new AbortController();
    const { approval, decision } = this.runner.requestApproval(
      s.id,
      ref,
      {
        kind: 'terminal',
        title: `Terminal: ${clip(command, 120)}`,
        detail: `$ ${command}\ncwd: ${cwd}\nRuns with bash -c as ubuntu, ${this.timeoutMs / 60000} min limit.`,
        risk: isHighRisk(command) ? 'high' : 'medium',
        // Exact-command session grant: the same text in this session's folder runs without asking again.
        scope: terminalScope(cwd, command),
        // You typed it yourself; in "Approve for me" only high-risk commands still ask.
        preApprovedBy: this.store.getSession(s.id)?.mode === 'auto' && !isHighRisk(command) ? 'mode:auto' : undefined,
      },
      ctrl.signal,
    );
    this.active.set(s.id, { approvalId: approval.id, ctrl });
    void decision.then((ok) => {
      if (!ok) {
        this.active.delete(s.id);
        this.write(s.id, `\n$ ${command}\n[not run: approval ${this.store.getApproval(approval.id)?.status ?? 'denied'}]\n`);
        return;
      }
      this.exec(s, cwd, command, ctrl);
    });
    return approval;
  }

  cancel(sid: string): boolean {
    const a = this.active.get(sid);
    if (!a) return false;
    a.ctrl.abort();
    if (a.proc?.pid) {
      try {
        process.kill(-a.proc.pid, 'SIGTERM');
        setTimeout(() => {
          try {
            process.kill(-a.proc!.pid!, 'SIGKILL');
          } catch {}
        }, 3000).unref();
      } catch {}
    }
    return true;
  }

  private write(sid: string, text: string) {
    const clean = redact(text);
    appendFileSync(this.logPath(sid), clean, { mode: 0o600 });
    this.store.addEvent(sid, null, 'terminal', { text: clean });
  }

  private exec(s: SessionRow, cwd: string, command: string, ctrl: AbortController) {
    this.store.setPref(`terminal_running:${s.id}`, '1');
    this.write(s.id, `\n$ ${command}   (${new Date().toISOString()})\n`);
    const p = spawn('bash', ['--noprofile', '--norc', '-c', command], { cwd, env: childEnv(this.agentPath, { HISTFILE: '/dev/null' }), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const a = this.active.get(s.id);
    if (a) a.proc = p;
    let buf = '';
    let tail = '';
    let timer: NodeJS.Timeout | null = null;
    const flush = () => {
      if (timer) clearTimeout(timer), (timer = null);
      if (buf) this.write(s.id, buf), (buf = '');
    };
    const onData = (d: Buffer) => {
      const t = d.toString('utf8');
      buf += t;
      tail = (tail + t).slice(-4000);
      if (buf.length > 8000) flush();
      else if (!timer) timer = setTimeout(flush, 200);
    };
    p.stdout!.on('data', onData);
    p.stderr!.on('data', onData);
    const limit = setTimeout(() => {
      buf += `\n[stopped: ${this.timeoutMs / 60000} min limit]\n`;
      this.cancel(s.id);
    }, this.timeoutMs);
    limit.unref();
    let ended = false;
    const end = (code: number | null, sig: string | null) => {
      if (ended) return;
      ended = true;
      clearTimeout(limit);
      flush();
      this.write(s.id, `[exit ${sig ?? code}${ctrl.signal.aborted ? ', cancelled' : ''}]\n`);
      if (BUILD_CMD.test(command)) {
        this.store.addRun({ session_id: s.id, job_id: 'terminal', command: clip(redact(command), 500), status: code === 0 ? 'completed' : 'failed', exit_code: code, output_tail: redact(tail) });
      }
      this.store.setPref(`terminal_running:${s.id}`, '0');
      this.active.delete(s.id);
    };
    p.on('error', (e) => {
      buf += `[could not start: ${e.message}]\n`;
      end(null, null);
    });
    p.on('exit', (code, sig) => end(code, sig));
  }
}
