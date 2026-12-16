import { homedir } from 'node:os';
import { join } from 'node:path';

/** Service settings. Everything has a safe default; the systemd unit sets the rest. */
export interface Config {
  /** Always a loopback address: Tailscale Serve is the only way in from the phone. */
  host: string;
  port: number;
  /** Root that holds the owner's repos. Projects are direct children of it. */
  projectsRoot: string;
  /** Private state (SQLite, worktrees, tmux socket). Never inside a tracked repo. */
  stateDir: string;
  /** Build reports and artifacts shown in Results. */
  reportsDir: string;
  /** Lock shared with the earlier emulator scripts (flock). */
  emulatorLock: string;
  /** Hostnames the browser may use (Host and Origin checks). */
  publicHosts: string[];
  /** Tailscale login allowed in. Empty = derive from `tailscale status`. */
  ownerLogin: string;
  maxJobs: number;
  /** Directory names under projectsRoot that are never offered. */
  excluded: string[];
  /** Shown as disabled: they run somewhere else. */
  external: Record<string, string>;
  /** PATH for agent CLIs. */
  agentPath: string;
  /**
   * Optional second listener on this node's Tailscale address (ip:port), for when tailnet HTTPS/Serve is not
   * enabled. Identity there comes from `tailscale whois` of the peer address; headers are ignored.
   */
  tailnetListen: string;
  /** Extra host names accepted on the tailnet listener (MagicDNS name). Port is appended. */
  tailnetNames: string[];
  /** ntfy server that delivers phone notifications (self-hosted or https://ntfy.sh). */
  ntfyUrl: string;
  /** ntfy topic. It acts as a password on a public server. Empty = notifications off. */
  ntfyTopic: string;
  /** Optional ntfy access token (sent as a Bearer token), for servers with access control. */
  ntfyToken: string;
  /** Base URL the phone calls for the Approve/Deny buttons. Must be a tailnet address. */
  notifyBase: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = homedir();
  const port = Number(env.CODING_PORT ?? 4517);
  const host = env.CODING_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    // The identity check depends on the peer being tailscaled on loopback.
    throw new Error(`CODING_HOST must be loopback, got ${host}`);
  }
  const publicHosts = (env.CODING_PUBLIC_HOSTS ?? 'dev-workstation.tail2a63a8.ts.net').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    ntfyUrl: (env.CODING_NTFY_URL ?? 'https://ntfy.sh').trim().replace(/\/+$/, ''),
    ntfyTopic: (env.CODING_NTFY_TOPIC ?? '').trim(),
    ntfyToken: (env.CODING_NTFY_TOKEN ?? '').trim(),
    notifyBase: (env.CODING_NOTIFY_BASE ?? (publicHosts[0] ? `https://${publicHosts[0]}` : '')).trim().replace(/\/+$/, ''),
    host,
    port,
    projectsRoot: env.CODING_PROJECTS_ROOT ?? join(home, 'projects'),
    stateDir: env.CODING_STATE_DIR ?? join(home, '.local', 'state', 'companion-coding'),
    reportsDir: env.CODING_REPORTS_DIR ?? join(home, 'setup-reports'),
    emulatorLock: env.CODING_EMULATOR_LOCK ?? join(home, 'setup-reports', 'emulator.lock'),
    publicHosts,
    ownerLogin: env.CODING_OWNER_LOGIN ?? '',
    maxJobs: Math.max(1, Math.min(8, Number(env.CODING_MAX_JOBS ?? 6))),
    excluded: ['cloudflare'],
    external: { sporty: 'Sporty runs on its own VM. Not available here.' },
    tailnetListen: env.CODING_TAILNET_LISTEN ?? '',
    tailnetNames: (env.CODING_TAILNET_NAMES ?? 'dev-workstation.tail2a63a8.ts.net,dev-workstation').split(',').map((s) => s.trim()).filter(Boolean),
    agentPath: [join(home, '.local', 'bin'), join(home, 'flutter', 'bin'), '/usr/local/go/bin', join(home, '.cargo', 'bin'), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
  };
}
