import { createHash, randomBytes } from 'node:crypto';
import type { EventRow, JobRow, SessionRow, Store } from './db.js';
import { clip, redact } from './sanitize.js';

/**
 * Phone notifications through ntfy (https://ntfy.sh, or a self-hosted server).
 *
 * * An agent action that needs the owner sends a notification with Approve and Deny buttons. The Android ntfy app
 *   runs a button's HTTP request in the background, so the owner decides without opening any app. Each button calls
 *   `POST <base>/api/notify/approvals/<id>/<approve|deny>` with a one-time token in `X-Notify-Token`. The server
 *   still requires the owner's Tailscale identity on that request, so the token alone is not enough.
 * * A job that ends (completed, failed, stopped, interrupted) sends a plain notification.
 *
 * It listens to the store's event stream, so the runner needs no notification code. Sending never blocks or
 * fails the agent: errors are logged (status codes only, never URLs, tokens or prompts) and dropped.
 */

export interface NotifyOptions {
  /** ntfy server base URL, e.g. https://ntfy.sh */
  url: string;
  topic: string;
  /** Optional ntfy access token. */
  token?: string;
  /** Base URL the phone uses to reach this service (tailnet only), without a trailing slash. */
  actionBase: string;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
  retryDelayMs?: number;
}

const TOPIC = /^[A-Za-z0-9_-]{16,64}$/;
const AGENT_NAMES: Record<string, string> = { kiro: 'Kiro', codex: 'Codex', antigravity: 'Antigravity' };
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** Why notifications cannot be enabled with these settings, or null when they can. */
export function notifyConfigProblem(o: { url: string; topic: string; actionBase: string }): string | null {
  if (!TOPIC.test(o.topic)) return 'CODING_NTFY_TOPIC must be 16-64 characters of A-Z a-z 0-9 _ - (on a public server the topic is the only secret)';
  if (!/^https?:\/\/[^/\s]+$/.test(o.url)) return 'CODING_NTFY_URL must be a bare http(s) URL';
  if (!/^https?:\/\/[^/\s]+$/.test(o.actionBase)) return 'CODING_NOTIFY_BASE must be a bare http(s) URL the phone can reach over Tailscale';
  return null;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export class NtfyNotifier {
  private fetchFn: typeof fetch;
  private log: (msg: string) => void;
  /** Approvals we sent a notification for, with their job (so ending the job clears them). */
  private open = new Map<string, string>();
  private steered = new Set<string>();
  private notified = new Set<string>();
  private chains = new Map<string, Promise<void>>();

  constructor(
    private store: Store,
    private o: NotifyOptions,
  ) {
    this.fetchFn = o.fetch ?? fetch;
    this.log = o.log ?? ((m) => console.error(m));
  }

  /** Starts listening to the store's events. Returns a function that stops. */
  attach(): () => void {
    return this.store.onEvent((e) => this.onEvent(e));
  }

  onEvent(e: EventRow) {
    let data: any;
    try {
      data = JSON.parse(e.data);
    } catch {
      return;
    }
    if (e.type === 'approval' && data?.approval) return this.onApproval(data.approval);
    if (e.type === 'status' && typeof data?.status === 'string') return this.onStatus(e, data);
  }

  private onApproval(a: { id: string; session_id: string; job_id: string; kind: string; title: string; detail: string; risk: string; status: string }) {
    if (a.status === 'pending') {
      if (this.open.has(a.id)) return;
      const s = this.store.getSession(a.session_id);
      if (!s) return;
      this.open.set(a.id, a.job_id);
      const token = randomBytes(32).toString('base64url');
      this.store.setNotifyToken(a.id, hashToken(token));
      const high = a.risk === 'high';
      const url = (decision: 'approve' | 'deny') => `${this.o.actionBase}/api/notify/approvals/${a.id}/${decision}`;
      const action = (label: string, decision: 'approve' | 'deny') => ({ action: 'http', label, url: url(decision), method: 'POST', headers: { 'X-Notify-Token': token }, clear: true });
      this.send(`approval-${a.id}`, {
        sequence_id: `approval-${a.id}`,
        title: `${high ? 'High risk: ' : ''}${s.project} · ${AGENT_NAMES[s.agent] ?? s.agent} needs approval`,
        message: clip(redact(`${a.title}\n${a.detail}`), 500),
        priority: high ? 5 : 4,
        tags: [high ? 'rotating_light' : 'lock'],
        actions: [action('Approve', 'approve'), action('Deny', 'deny')],
      });
      return;
    }
    // Expired approvals are cleared even after a restart, when this process no longer remembers sending them.
    if (this.open.delete(a.id) || a.status === 'expired') this.clear(`approval-${a.id}`);
  }

  private onStatus(e: EventRow, d: { status: string; jobId?: string; reason?: string }) {
    const jobId = d.jobId ?? e.job_id;
    if (!jobId) return;
    if (d.status === 'cancelling' && d.reason === 'steered') {
      this.steered.add(jobId);
      return;
    }
    if (!TERMINAL.has(d.status)) return;
    // The job is over, so approvals still waiting on it can no longer be answered.
    for (const [id, job] of [...this.open]) {
      if (job === jobId) {
        this.open.delete(id);
        this.clear(`approval-${id}`);
      }
    }
    if (this.notified.has(jobId)) return;
    this.notified.add(jobId);
    if (this.notified.size > 500) this.notified.delete(this.notified.values().next().value!);
    // A message that steers a running turn ends it as "cancelled" and starts the next one: not a finish.
    if (this.steered.delete(jobId)) return;
    const s = this.store.getSession(e.session_id);
    const j = this.store.getJob(jobId);
    // A turn run for another agent's "ask another agent" call reports through its parent.
    if (!s || !j || this.store.delegation(s.id)) return;
    // Cancelled while still queued: it never ran, and the owner just did it themselves.
    if (d.status === 'cancelled' && !j.started_at) return;
    this.finished(s, j, d.status);
  }

  private finished(s: SessionRow, j: JobRow, status: string) {
    const started = Date.parse(j.started_at ?? j.created_at);
    const ended = Date.parse(j.ended_at ?? new Date().toISOString());
    const took = formatDuration(ended - started);
    const who = `${s.project} · ${AGENT_NAMES[s.agent] ?? s.agent}`;
    const t: Record<string, { title: string; priority: number; tag: string }> = {
      completed: { title: `${who} finished`, priority: 3, tag: 'white_check_mark' },
      failed: { title: `${who} failed`, priority: 4, tag: 'x' },
      cancelled: { title: `${who} stopped`, priority: 2, tag: 'stop_sign' },
      interrupted: { title: `${who} interrupted`, priority: 4, tag: 'warning' },
    };
    const x = t[status]!;
    const lines = [clip(redact(s.title), 120), status === 'interrupted' ? 'The coding service restarted.' : `Took ${took}`];
    if (status === 'failed' && j.error) lines.push(clip(redact(j.error), 200));
    this.send(`job-${j.id}`, { sequence_id: `job-${j.id}`, title: x.title, message: lines.join('\n'), priority: x.priority, tags: [x.tag] });
  }

  // ---- delivery
  private headers(json: boolean): Record<string, string> {
    return { ...(json ? { 'Content-Type': 'application/json' } : {}), ...(this.o.token ? { Authorization: `Bearer ${this.o.token}` } : {}) };
  }

  /** Per-key ordering, so a "clear" can never overtake the notification it clears. */
  private queue(key: string, fn: () => Promise<void>) {
    const next = (this.chains.get(key) ?? Promise.resolve())
      .then(fn)
      .catch((err: Error) => this.log(`notify: ${err.message}`))
      .finally(() => {
        if (this.chains.get(key) === next) this.chains.delete(key);
      });
    this.chains.set(key, next);
  }

  private send(key: string, body: Record<string, unknown>) {
    this.queue(key, () => this.request('POST', `${this.o.url}/`, JSON.stringify({ topic: this.o.topic, ...body }), true));
  }

  private clear(key: string) {
    this.queue(key, () => this.request('PUT', `${this.o.url}/${this.o.topic}/${key}/clear`, undefined, false));
  }

  /** One retry for network errors and 5xx. Messages never include the URL or response body. */
  private async request(method: string, url: string, body: string | undefined, json: boolean) {
    let last = 'unknown error';
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, this.o.retryDelayMs ?? 2000));
      try {
        const res = await this.fetchFn(url, { method, headers: this.headers(json), body, signal: AbortSignal.timeout(8000) });
        if (res.ok) return;
        last = `ntfy answered HTTP ${res.status}`;
        if (res.status < 500) break;
      } catch (e) {
        last = `ntfy request failed (${(e as Error).name})`;
      }
    }
    throw new Error(last);
  }
}
