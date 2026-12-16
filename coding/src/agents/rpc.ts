import { spawn, type ChildProcess } from 'node:child_process';
import { childEnv } from '../sanitize.js';

type Id = number | string;
type Handler = (params: any, id: Id) => Promise<unknown> | unknown;

/**
 * Newline-delimited JSON-RPC 2.0 over a child process's stdio. Used by both ACP (Kiro, Antigravity) and the
 * Codex app-server. Prompts travel inside JSON bodies on stdin; nothing is ever put through a shell.
 */
export class RpcPeer {
  readonly proc: ChildProcess;
  private buf = '';
  private nextId = 1;
  private pending = new Map<Id, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private notify = new Map<string, (params: any) => void>();
  private requests = new Map<string, Handler>();
  private fallbackNotify: ((method: string, params: any) => void) | null = null;
  private stderrTail = '';
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    cmd: string,
    args: string[],
    opts: { cwd: string; path: string; jsonrpcField?: boolean; env?: NodeJS.ProcessEnv },
  ) {
    this.jsonrpc = opts.jsonrpcField ?? true;
    // detached: own process group, so cancel can kill the agent and anything it spawned.
    this.proc = spawn(cmd, args, { cwd: opts.cwd, env: childEnv(opts.path, opts.env), stdio: ['pipe', 'pipe', 'pipe'], detached: true, shell: false });
    this.exited = new Promise((res) => this.proc.on('exit', (code, signal) => res({ code, signal })));
    this.proc.on('error', (e) => this.failAll(new Error(`could not start ${cmd}: ${e.message}`)));
    this.proc.on('exit', (code, signal) => this.failAll(new Error(`${cmd} exited (${signal ?? code})`)));
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stdout!.on('data', (d: string) => this.onData(d));
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stderr!.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
    });
    this.proc.stdin!.on('error', () => {});
  }
  private jsonrpc: boolean;

  stderr() {
    return this.stderrTail;
  }

  onNotification(method: string, fn: (params: any) => void) {
    this.notify.set(method, fn);
  }
  onAnyNotification(fn: (method: string, params: any) => void) {
    this.fallbackNotify = fn;
  }
  onRequest(method: string, fn: Handler) {
    this.requests.set(method, fn);
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notifyPeer(method: string, params?: unknown) {
    this.send(params === undefined ? { method } : { method, params });
  }

  private send(msg: Record<string, unknown>) {
    if (!this.proc.stdin!.writable) return;
    this.proc.stdin!.write(JSON.stringify(this.jsonrpc ? { jsonrpc: '2.0', ...msg } : msg) + '\n');
  }

  private failAll(e: Error) {
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private onData(d: string) {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        continue; // non-protocol output (banners); ignored, never forwarded
      }
      void this.dispatch(m);
    }
    if (this.buf.length > 16 * 1024 * 1024) this.buf = ''; // runaway line guard
  }

  private async dispatch(m: any) {
    if (m.method === undefined && m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(String(m.error.message ?? 'rpc error')), { data: m.error }));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method !== 'string') return;
    if (m.id !== undefined && m.id !== null) {
      const h = this.requests.get(m.method);
      if (!h) {
        this.send({ id: m.id, error: { code: -32601, message: 'method not supported by Companion Coding' } });
        return;
      }
      try {
        const result = await h(m.params, m.id);
        this.send({ id: m.id, result });
      } catch (e) {
        this.send({ id: m.id, error: { code: -32000, message: (e as Error).message } });
      }
      return;
    }
    const n = this.notify.get(m.method);
    if (n) n(m.params);
    else this.fallbackNotify?.(m.method, m.params);
  }

  /** SIGTERM the whole process group, SIGKILL after a grace period. */
  async kill(graceMs = 4000) {
    const pid = this.proc.pid;
    if (!pid || this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {}
    const t = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
    }, graceMs);
    await this.exited;
    clearTimeout(t);
    try {
      process.kill(-pid, 'SIGKILL'); // stragglers left in the group
    } catch {}
  }
}
