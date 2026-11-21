import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { run } from './projects.js';

export interface Identity {
  login: string;
  name?: string;
  via: 'serve' | 'tailnet';
}

/**
 * Finds the uid that owns the client end of a loopback TCP connection by reading /proc/net/tcp{,6}.
 * tailscaled runs as root, so Serve traffic comes from uid 0; an agent or any other process running as
 * ubuntu that connects to the loopback port and forges Tailscale-User-* headers is not uid 0.
 */
export function loopbackPeerUid(sock: Socket, procRoot = '/proc'): number | null {
  const rport = sock.remotePort;
  const lport = sock.localPort;
  if (!rport || !lport) return null;
  const want = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
  for (const f of ['net/tcp', 'net/tcp6']) {
    let text: string;
    try {
      text = readFileSync(`${procRoot}/${f}`, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 8) continue;
      const local = c[1]!.split(':')[1];
      const rem = c[2]!.split(':')[1];
      if (local === want(rport) && rem === want(lport)) return Number(c[7]);
    }
  }
  return null;
}

/** 100.64.0.0/10 (Tailscale CGNAT range) or the Tailscale ULA prefix. */
export function isTailnetAddr(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, '');
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(v4);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

export type Identify = (req: IncomingMessage, listener: 'loopback' | 'tailnet') => Promise<Identity | null>;

const whoisCache = new Map<string, { at: number; id: Identity | null }>();

/** Production identity: Serve headers (only from a root-owned peer socket) or `tailscale whois` of the peer IP. */
export const tailscaleIdentify: Identify = async (req, listener) => {
  const sock = req.socket;
  if (listener === 'loopback') {
    const login = req.headers['tailscale-user-login'];
    if (typeof login !== 'string' || !login) return null;
    if (loopbackPeerUid(sock) !== 0) return null;
    const name = req.headers['tailscale-user-name'];
    return { login, name: typeof name === 'string' ? decodeHeader(name) : undefined, via: 'serve' };
  }
  const ip = sock.remoteAddress ?? '';
  if (!isTailnetAddr(ip)) return null;
  // A process on this VM connecting from the VM's own tailnet address would whois as the owner. Refuse it:
  // the owner's phone/laptop is always a different node.
  const self = await selfTailnetIps();
  if (!self.size || self.has(ip.replace(/^::ffff:/, '').toLowerCase())) return null; // empty = unknown: fail closed
  const hit = whoisCache.get(ip);
  if (hit && Date.now() - hit.at < 60_000) return hit.id;
  const r = await run('tailscale', ['whois', '--json', ip.replace(/^::ffff:/, '')], { timeoutMs: 5000 });
  let id: Identity | null = null;
  try {
    const j = JSON.parse(r.stdout);
    const login = j?.UserProfile?.LoginName;
    // Tagged devices have no user; they are never the owner.
    if (typeof login === 'string' && login && !(j?.Node?.Tags?.length > 0)) id = { login, name: j.UserProfile.DisplayName, via: 'tailnet' };
  } catch {}
  whoisCache.set(ip, { at: Date.now(), id });
  return id;
};

let selfIps: { at: number; ips: Set<string> } | null = null;
async function selfTailnetIps(): Promise<Set<string>> {
  if (selfIps && Date.now() - selfIps.at < 300_000) return selfIps.ips;
  const r = await run('tailscale', ['ip'], { timeoutMs: 5000 });
  const ips = new Set(r.stdout.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!ips.size) return ips;
  selfIps = { at: Date.now(), ips };
  return ips;
}

function decodeHeader(v: string) {
  // Tailscale encodes non-ASCII names as RFC 2047 =?utf-8?q?…?=; show them raw otherwise.
  return v.length > 200 ? v.slice(0, 200) : v;
}

/** The owner is the login of the user who owns this node, unless configured explicitly. */
export async function ownerLogin(configured: string): Promise<string> {
  if (configured) return configured;
  const r = await run('tailscale', ['status', '--json', '--peers=false'], { timeoutMs: 10_000 });
  const j = JSON.parse(r.stdout);
  const uid = String(j?.Self?.UserID ?? '');
  const login = j?.User?.[uid]?.LoginName;
  if (typeof login !== 'string' || !login) throw new Error('could not derive owner login from tailscale status');
  return login;
}

export interface AuthSession {
  login: string;
  csrf: string;
}

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

/** Cookie sessions stored hashed in SQLite, so a service restart doesn't log the phone out. */
export class SessionStore {
  constructor(
    private db: DatabaseSync,
    private ttlMs = 14 * 24 * 3600_000,
  ) {
    db.exec('CREATE TABLE IF NOT EXISTS auth_sessions (token_hash TEXT PRIMARY KEY, login TEXT NOT NULL, csrf TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL)');
    db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(Date.now());
  }
  create(login: string): { token: string; csrf: string } {
    const token = randomBytes(32).toString('base64url');
    const csrf = randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO auth_sessions (token_hash, login, csrf, created_at, expires_at) VALUES (?,?,?,?,?)').run(hash(token), login, csrf, new Date().toISOString(), Date.now() + this.ttlMs);
    return { token, csrf };
  }
  get(token: string | undefined): AuthSession | null {
    if (!token || token.length > 100) return null;
    const r = this.db.prepare('SELECT login, csrf, expires_at FROM auth_sessions WHERE token_hash = ?').get(hash(token)) as { login: string; csrf: string; expires_at: number } | undefined;
    if (!r || r.expires_at < Date.now()) return null;
    return { login: r.login, csrf: r.csrf };
  }
}

export function csrfMatches(expected: string, got: unknown): boolean {
  if (typeof got !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
