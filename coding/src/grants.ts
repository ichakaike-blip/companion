import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isHighRisk } from './agents/policy.js';
import { isInside } from './projects.js';
import { clip, redact } from './sanitize.js';

/**
 * Remembered ("Always approve for this session") authorisation.
 *
 * The server, not the agent CLI, remembers the owner's decision. A grant covers one normalised action
 * signature inside one session (and so one project checkout), for the owner who made it:
 *
 *  - `execute`  an agent shell command: the exact command text (only leading/trailing whitespace trimmed)
 *               plus every canonical directory/path the agent attached, all inside the checkout. No prefix, substring or glob matching.
 *  - `edit`     an agent file edit of one canonical file path inside the checkout. A multi-file edit is
 *               covered only when every file has its own grant.
 *  - `terminal` a terminal-console command: exact command text in the session folder.
 *
 * Never rememberable (approve once only): anything the policy flags high risk (deletes, moves, git push,
 * deploy CLIs, sudo, rm -rf, credential files), network fetches, reads outside the project, commands that
 * reach other hosts or mention credentials, paths with `..`, symlinked targets, and paths that resolve
 * outside the checkout.
 */
export type GrantKind = 'execute' | 'edit' | 'terminal';

export interface ScopeItem {
  kind: GrantKind;
  /** Canonical, exact signature. For commands: JSON [dir, command]. For edits: the canonical file path. */
  target: string;
  /** Human-readable, redacted. */
  label: string;
}

export interface ActionScope {
  rememberable: boolean;
  /** What "Always approve" would cover, or why it is not offered. */
  label: string;
  reason: string;
  items: ScopeItem[];
}

/** Commands that leave the machine or reach other hosts: approve once only, even when not "high risk". */
const EXTERNAL_CMD = /\b(curl|wget|nc|ncat|netcat|socat|telnet|ftp|sftp|ssh|scp|rsync|git\s+(push|pull|fetch|clone|remote|submodule|send-email))\b/i;
/** Env-var references that look like credentials ($GITHUB_TOKEN, ${API_KEY}, $PASSWORD ...). */
const SECRET_VAR = /\$\{?[A-Za-z_]*(TOKEN|KEY|SECRET|PASS|PASSWORD|CRED|AUTH)[A-Za-z_]*\}?/i;
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\0-\x08\x0b-\x1f\x7f]/;

const no = (reason: string, items: ScopeItem[] = []): ActionScope => ({ rememberable: false, label: '', reason, items });

/** Normalises a command for exact matching. Only outer whitespace is trimmed; nothing inside is rewritten. */
export function normalizeCommand(cmd: string): string {
  return cmd.trim();
}

/** Why a command can't be remembered, or null when it can. */
export function commandNotRememberable(cmd: string): string | null {
  if (!cmd) return 'command with no visible text';
  if (cmd.length > 2000) return 'command is too long to remember';
  if (BAD_CHARS.test(cmd)) return 'command contains control characters';
  if (isHighRisk(cmd)) return 'irreversible, external or credential-touching commands can only be approved once';
  if (EXTERNAL_CMD.test(cmd)) return 'commands that reach other hosts can only be approved once';
  if (SECRET_VAR.test(cmd) || redact(cmd) !== cmd) return 'commands that mention credentials can only be approved once';
  return null;
}

/**
 * Resolves `p` against `cwd`, following symlinks in every existing ancestor, and checks it stays inside the
 * canonical checkout. Returns the canonical path, or a reason it can't be used for a remembered grant.
 */
export function canonicalInside(cwd: string, p: string): { path: string } | { reason: string } {
  if (typeof p !== 'string' || !p || p.includes('\0')) return { reason: 'invalid path' };
  if (p.split(/[\\/]+/).includes('..')) return { reason: 'paths with ".." can only be approved once' };
  let root: string;
  try {
    root = realpathSync(cwd);
  } catch {
    return { reason: 'session folder is missing' };
  }
  const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
  // The target itself must not be a symlink (it could point anywhere later).
  try {
    if (lstatSync(abs).isSymbolicLink()) return { reason: 'symlinked files can only be approved once' };
  } catch {}
  // Canonicalise the nearest existing ancestor, then re-append the not-yet-existing tail.
  let head = abs;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return { reason: 'invalid path' };
    tail.unshift(basename(head));
    head = parent;
  }
  let real: string;
  try {
    real = realpathSync(head);
  } catch {
    return { reason: 'invalid path' };
  }
  const canonical = tail.length ? join(real, ...tail) : real;
  if (!isInside(root, canonical)) return { reason: 'paths outside the session checkout can only be approved once' };
  return { path: canonical };
}

function rel(root: string, p: string) {
  let r: string;
  try {
    r = relative(realpathSync(root), p);
  } catch {
    r = p;
  }
  return r === '' ? '.' : r.split(sep).join('/');
}

function commandScope(kind: 'execute' | 'terminal', cwd: string, rawCmd: string, paths: string[]): ActionScope {
  const cmd = normalizeCommand(rawCmd ?? '');
  const why = commandNotRememberable(cmd);
  if (why) return no(why);
  let root: string;
  try {
    root = realpathSync(cwd);
  } catch {
    return no('session folder is missing');
  }
  // Every directory/path the agent attached (e.g. its working directory) is part of the exact signature.
  const dirs = new Set<string>();
  for (const p of paths) {
    const c = canonicalInside(cwd, p);
    if ('reason' in c) return no(c.reason === 'paths outside the session checkout can only be approved once' ? 'commands run outside the session checkout can only be approved once' : c.reason);
    dirs.add(c.path);
  }
  const extra = [...dirs].filter((d) => d !== root).sort();
  const where = extra.length ? extra.map((d) => rel(cwd, d)).join(', ') : 'the session folder';
  const shown = clip(redact(cmd), 300);
  const label = `${kind === 'terminal' ? 'Terminal command' : 'Agent command'} exactly \`${shown}\` in ${where}`;
  return { rememberable: true, label, reason: 'exact command text in this directory, this session only', items: [{ kind, target: JSON.stringify([root, cmd, extra]), label }] };
}

/**
 * What a remembered grant for this action would cover. `risk` is the policy's risk for the action: high risk
 * is never rememberable.
 */
export function actionScope(cwd: string, a: { kind: string; command?: string | null; paths: string[] }, risk: string): ActionScope {
  if (risk === 'high') return no('high-risk actions (destructive, external, credentials, .git, outside the project) can only be approved once');
  switch (a.kind) {
    case 'execute':
      return commandScope('execute', cwd, a.command ?? '', a.paths);
    case 'edit': {
      if (!a.paths.length) return no('file change with no path');
      const items: ScopeItem[] = [];
      for (const p of a.paths) {
        const c = canonicalInside(cwd, p);
        if ('reason' in c) return no(c.reason);
        if (items.some((i) => i.target === c.path)) continue;
        items.push({ kind: 'edit', target: c.path, label: `Edit file ${rel(cwd, c.path)}` });
      }
      const label = items.length === 1 ? `Agent edits to exactly ${rel(cwd, items[0]!.target)}` : `Agent edits to exactly these ${items.length} files: ${items.map((i) => rel(cwd, i.target)).join(', ')}`;
      return { rememberable: true, label: clip(label, 400), reason: 'these exact file paths, this session only', items };
    }
    case 'fetch':
      return no('network access can only be approved once');
    case 'read':
    case 'search':
    case 'think':
      return no('reads outside the project can only be approved once');
    case 'delete':
    case 'move':
      return no('deletes and moves can only be approved once');
    default:
      return no(`"${clip(a.kind, 40)}" actions can only be approved once`);
  }
}

export function terminalScope(cwd: string, command: string): ActionScope {
  return commandScope('terminal', cwd, command, []);
}
