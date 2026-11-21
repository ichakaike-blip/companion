import { isAbsolute, resolve } from 'node:path';
import { isInside } from '../projects.js';
import type { PermissionMode } from '../db.js';

/**
 * Server-side permission policy. Every action an agent asks to take passes through `decide` before the
 * agent is told yes. "allow" means pre-authorised (read-only, an edit inside the session's checkout in
 * edits mode, or anything not high risk in auto mode); "ask" means a pending approval the owner must decide;
 * "deny" is refused outright.
 *
 * Auto mode ("Approve for me") runs edits, deletes, moves, commands and web fetches without asking. It still
 * asks for: high-risk commands (git push / reset --hard, rm -rf, cloud and deploy CLIs, sudo, ssh, anything
 * naming credentials), any change outside the session checkout, credential-like or .git paths, reads in
 * hidden folders outside the project (~/.config, ~/.ssh ...), commands with no visible text, and unknown kinds.
 */
export type Verdict = { verdict: 'allow' | 'ask' | 'deny'; risk: 'low' | 'medium' | 'high'; reason: string };

export interface ActionRequest {
  /** read | search | fetch | edit | delete | move | execute | think | other (ACP kinds; Codex maps onto these) */
  kind: string;
  command?: string | null;
  paths: string[];
}

/** Commands that are irreversible or leave the machine. Always need the owner and are flagged high risk. */
const HIGH_RISK = [
  /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|branch\s+-D|rebase|filter-branch|update-ref)\b/i,
  /\b(rm\s+-[a-z]*r[a-z]*f?|rm\s+-[a-z]*f[a-z]*r|shred|mkfs|dd\s+if=)\b/i,
  /\b(gcloud|firebase|aws|az|kubectl|terraform|pulumi|flyctl|vercel|netlify|wrangler|heroku)\b/i,
  /\b(npm|pnpm|yarn)\s+publish\b/i,
  /\b(sudo|su|chmod\s+-R|chown|systemctl|tailscale|ssh|scp|rsync)\b/i,
  /\bcurl\b[^|]*\|\s*(ba|z)?sh\b/i,
  /(^|[\s/])\.env(\.|\b)|id_rsa|id_ed25519|\.pem\b|\.p12\b|\.jks\b|keystore|credentials|\.aws\/|\.ssh\/|antigravity-oauth|\.codex\/auth/i,
];

/** Paths an agent must never touch, even with approval in edits mode they are flagged high risk. */
const SECRET_PATH = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|jks|keystore)|google-services\.json|GoogleService-Info\.plist|service-account[^/]*\.json)$|(^|\/)\.(git|ssh|aws|gnupg)(\/|$)/i;

export function isHighRisk(command: string): boolean {
  return HIGH_RISK.some((re) => re.test(command));
}
/** Modes that let the agent write the checkout without asking (one such job per checkout at a time). */
export function writesWithoutAsking(mode: PermissionMode): boolean {
  return mode === 'edits' || mode === 'auto';
}
/** A path inside a hidden folder (/.config/, /.ssh/ ...): reading those outside the project still asks in auto mode. */
const HIDDEN_DIR = /\/\.[^/]+\//;

export function decide(mode: PermissionMode, cwd: string, a: ActionRequest): Verdict {
  const paths = a.paths.map((p) => (isAbsolute(p) ? resolve(p) : resolve(cwd, p)));
  const outside = paths.filter((p) => !isInside(cwd, p));
  const secret = paths.some((p) => SECRET_PATH.test(p));
  switch (a.kind) {
    case 'read':
    case 'search':
    case 'think':
      if (secret) return { verdict: 'ask', risk: 'high', reason: 'reads a credential-like file' };
      if (outside.length && mode === 'auto' && !outside.some((p) => HIDDEN_DIR.test(`${p}/`))) return { verdict: 'allow', risk: 'low', reason: 'read outside the project (approve for me)' };
      if (outside.length) return { verdict: 'ask', risk: 'medium', reason: 'reads outside the project' };
      return { verdict: 'allow', risk: 'low', reason: 'read-only inside the project' };
    case 'edit':
    case 'delete':
    case 'move': {
      if (secret) return { verdict: 'ask', risk: 'high', reason: 'changes a credential-like or .git file' };
      if (outside.length || !paths.length) return { verdict: 'ask', risk: 'high', reason: outside.length ? 'changes files outside the project' : 'file change with no path' };
      if (mode === 'auto') return { verdict: 'allow', risk: 'low', reason: `${a.kind} inside the session checkout (approve for me)` };
      if (mode === 'edits' && a.kind === 'edit') return { verdict: 'allow', risk: 'low', reason: 'edit inside the session checkout (edits mode)' };
      return { verdict: 'ask', risk: a.kind === 'edit' ? 'medium' : 'high', reason: `${a.kind} needs approval` };
    }
    case 'execute': {
      const cmd = a.command ?? '';
      if (!cmd.trim()) return { verdict: 'ask', risk: 'high', reason: 'command with no visible text' };
      if (isHighRisk(cmd)) return { verdict: 'ask', risk: 'high', reason: 'irreversible, external or credential-touching command' };
      if (mode === 'auto') return { verdict: 'allow', risk: 'low', reason: 'command (approve for me)' };
      return { verdict: 'ask', risk: 'medium', reason: 'commands always need approval' };
    }
    case 'delegate':
      // Starts another agent in this checkout; its own actions are approved separately.
      if (mode === 'auto') return { verdict: 'allow', risk: 'low', reason: 'asks another agent (approve for me)' };
      return { verdict: 'ask', risk: 'medium', reason: 'hands work to another agent in this project' };
    case 'delegate_status':
      return { verdict: 'allow', risk: 'low', reason: 'reads another agent\'s progress' };
    case 'fetch':
      if (mode === 'auto') return { verdict: 'allow', risk: 'low', reason: 'network read (approve for me)' };
      return { verdict: 'ask', risk: 'medium', reason: 'network access' };
    default:
      return { verdict: 'ask', risk: 'high', reason: `unrecognised action kind "${a.kind}"` };
  }
}
