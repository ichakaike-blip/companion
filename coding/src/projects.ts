import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, existsSync, mkdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { join, sep, resolve } from 'node:path';
import type { Config } from './config.js';
import { childEnv, clip, redact } from './sanitize.js';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with an argv array. Never a shell: arguments are passed as-is. */
export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((res) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, timeout: opts.timeoutMs ?? 20_000, maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024, env: opts.env ?? childEnv(process.env.PATH ?? '/usr/bin:/bin'), shell: false },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
        res({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

const git = (cwd: string, args: string[], timeoutMs = 20_000) => run('git', ['-C', cwd, ...args], { cwd, timeoutMs });

export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface Project {
  id: string;
  path: string;
  disabled?: string;
}

/** True when `child` is `root` or inside it, after resolving both. */
export function isInside(root: string, child: string): boolean {
  const r = resolve(root);
  const c = resolve(child);
  return c === r || c.startsWith(r + sep);
}

/**
 * The fixed allowlist: direct children of the projects root that are real directories (not symlinks),
 * hold a .git entry, and resolve to themselves. Excluded names never appear; external ones appear disabled.
 */
export function scanProjects(cfg: Config): Project[] {
  const root = realpathSync(cfg.projectsRoot);
  const out: Project[] = [];
  for (const name of readdirSync(root).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))) {
    if (!SAFE_NAME.test(name) || cfg.excluded.includes(name)) continue;
    const p = join(root, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (!existsSync(join(p, '.git'))) continue;
    if (realpathSync(p) !== p) continue;
    const disabled = cfg.external[name];
    out.push(disabled ? { id: name, path: p, disabled } : { id: name, path: p });
  }
  return out;
}

export class Projects {
  private list: Project[] = [];
  constructor(private cfg: Config) {
    this.refresh();
  }
  refresh() {
    this.list = scanProjects(this.cfg);
    return this.list;
  }
  all() {
    return this.list;
  }
  /** Looks a project up by id only. Anything else (paths, "..", unknown names) is refused. */
  get(id: unknown): Project {
    if (typeof id !== 'string' || !SAFE_NAME.test(id)) throw new HttpError(400, 'bad project');
    const p = this.list.find((x) => x.id === id);
    if (!p) throw new HttpError(404, 'unknown project');
    if (p.disabled) throw new HttpError(403, p.disabled);
    return p;
  }
  worktreeRoot() {
    return join(this.cfg.stateDir, 'worktrees');
  }
  /** A session's working directory must still be the project itself or one of our worktrees. */
  assertCwd(cwd: string) {
    let real: string;
    try {
      real = realpathSync(cwd);
    } catch {
      throw new HttpError(409, 'working directory is gone');
    }
    const okProject = this.list.some((p) => !p.disabled && real === p.path);
    const okWorktree = isInside(this.worktreeRoot(), real) && real !== resolve(this.worktreeRoot());
    if (!okProject && !okWorktree) throw new HttpError(403, 'working directory is outside the allowlist');
    return real;
  }
}

/**
 * Creates a new project: `<projectsRoot>/<name>` with `git init -b main`, a README and a first commit. With
 * `github`, also a private GitHub repo (gh, signed in on this VM) set as origin and pushed. The folder is created
 * only if nothing with that name exists; a GitHub failure leaves the local project in place and is reported.
 */
export async function createProject(cfg: Config, name: unknown, opts: { github?: boolean; description?: string } = {}): Promise<{ id: string; path: string; github?: { url?: string; error?: string } }> {
  if (typeof name !== 'string' || !SAFE_NAME.test(name)) throw new HttpError(400, 'project name: letters, digits, dot, dash or underscore, starting with a letter or digit (max 64)');
  if (cfg.excluded.includes(name) || name in cfg.external) throw new HttpError(409, `"${name}" is reserved`);
  const root = realpathSync(cfg.projectsRoot);
  const path = join(root, name);
  try {
    mkdirSync(path, { mode: 0o755 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, `a folder named "${name}" already exists`);
    throw e;
  }
  const step = async (args: string[]) => {
    const r = await git(path, args);
    if (r.code !== 0) throw new HttpError(500, `git ${args[0]} failed: ${r.stderr.trim().split('\n')[0]}`);
  };
  try {
    await step(['init', '-q', '-b', 'main']);
    const desc = typeof opts.description === 'string' ? opts.description.replace(/[\r\n]+/g, ' ').trim().slice(0, 300) : '';
    writeFileSync(join(path, 'README.md'), `# ${name}\n${desc ? `\n${desc}\n` : ''}`);
    await step(['add', 'README.md']);
    await step(['commit', '-q', '-m', 'Initial commit']);
  } catch (e) {
    rmSync(path, { recursive: true, force: true });
    throw e;
  }
  if (!opts.github) return { id: name, path };
  const r = await run('gh', ['repo', 'create', name, '--private', '--source', path, '--remote', 'origin', '--push'], { cwd: path, timeoutMs: 90_000, env: { ...childEnv(process.env.PATH ?? '/usr/bin:/bin'), HOME: process.env.HOME ?? '', GH_PROMPT_DISABLED: '1' } });
  if (r.code !== 0) return { id: name, path, github: { error: (r.stderr || r.stdout).trim().split('\n').slice(-1)[0]?.slice(0, 300) || 'gh repo create failed' } };
  const url = (r.stdout + r.stderr).match(/https:\/\/github\.com\/[^\s]+/)?.[0];
  return { id: name, path, github: { url } };
}
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface FileChange {
  path: string;
  status: string;
  staged: boolean;
  untracked: boolean;
}

export interface RepoStatus {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  changes: FileChange[];
  worktrees: Array<{ path: string; branch: string | null; head: string | null; ours: boolean }>;
}

/** Parses `git status --porcelain=v1 -z`. Rename entries carry the old path in the next field. */
export function parsePorcelain(z: string): FileChange[] {
  const parts = z.split('\0');
  const out: FileChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    const x = e[0]!;
    const y = e[1]!;
    const path = e.slice(3);
    if (x === 'R' || x === 'C') i++; // skip the original path
    const untracked = x === '?' && y === '?';
    out.push({ path, status: untracked ? '??' : `${x}${y}`.trim(), staged: !untracked && x !== ' ', untracked });
  }
  return out;
}

export async function repoStatus(cwd: string, worktreeRoot?: string): Promise<RepoStatus> {
  const [b, s, w] = await Promise.all([
    git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no']),
    git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    git(cwd, ['worktree', 'list', '--porcelain']),
  ]);
  let branch: string | null = null;
  let head: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  for (const line of b.stdout.split('\0')) {
    if (line.startsWith('# branch.head ')) branch = line.slice(14) === '(detached)' ? null : line.slice(14);
    else if (line.startsWith('# branch.oid ')) head = line.slice(13, 13 + 12);
    else if (line.startsWith('# branch.upstream ')) upstream = line.slice(18);
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) (ahead = Number(m[1])), (behind = Number(m[2]));
    }
  }
  const worktrees: RepoStatus['worktrees'] = [];
  let cur: { path: string; branch: string | null; head: string | null; ours: boolean } | null = null;
  for (const line of w.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), branch: null, head: null, ours: worktreeRoot ? isInside(worktreeRoot, line.slice(9)) : false };
      worktrees.push(cur);
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5, 17);
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return { branch, head, upstream, ahead, behind, changes: parsePorcelain(s.stdout).slice(0, 500), worktrees };
}

const DIFF_MAX = 400_000;

/** The diff for one changed file, or for all of them. The file must be in the changed list (no arbitrary paths). */
export async function fileDiff(cwd: string, file?: string): Promise<{ diff: string; truncated: boolean }> {
  const changes = parsePorcelain((await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout);
  let targets = changes;
  if (file !== undefined) {
    const hit = changes.find((c) => c.path === file);
    if (!hit) throw new HttpError(404, 'that file has no changes');
    targets = [hit];
  }
  const hasHead = (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
  let out = '';
  const tracked = targets.filter((t) => !t.untracked).map((t) => t.path);
  if (tracked.length) {
    const r = await git(cwd, ['diff', '--no-color', '--no-ext-diff', hasHead ? 'HEAD' : '--cached', '--', ...tracked], 30_000);
    out += r.stdout;
  }
  for (const t of targets.filter((t) => t.untracked).slice(0, 50)) {
    const abs = join(cwd, t.path);
    // Never follow a symlink out of the tree, and skip big or binary-looking files.
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        out += `\n# ${t.path}: new symlink (not shown)\n`;
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > 512 * 1024) {
        out += `\n# ${t.path}: new file, ${st.size} bytes (too big to show)\n`;
        continue;
      }
    } catch {
      continue;
    }
    const r = await git(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', t.path]);
    out += r.stdout;
    if (out.length > DIFF_MAX) break;
  }
  const truncated = out.length > DIFF_MAX;
  return { diff: redact(clip(out, DIFF_MAX)), truncated };
}

/** Commits on a worktree branch that its base doesn't have. */
export async function branchLog(cwd: string, base: string): Promise<string> {
  const r = await git(cwd, ['log', '--oneline', '--no-color', '-n', '50', `${base}..HEAD`]);
  return r.code === 0 ? r.stdout : '';
}

/**
 * New worktree on a fresh branch from the project's current HEAD. The owner's checkout, its branch and its
 * uncommitted changes are not touched (they also aren't copied in).
 */
export async function createWorktree(project: Project, worktreeRoot: string, shortId: string): Promise<{ path: string; branch: string; base: string }> {
  if (!/^[a-z0-9]{6,16}$/.test(shortId)) throw new HttpError(400, 'bad id');
  const dir = join(worktreeRoot, project.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, shortId);
  if (existsSync(path)) throw new HttpError(409, 'worktree exists');
  const base = (await git(project.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim() || 'HEAD';
  const branch = `coding/${shortId}`;
  const r = await git(project.path, ['worktree', 'add', '-b', branch, path, 'HEAD'], 120_000);
  if (r.code !== 0) throw new HttpError(500, `git worktree add failed: ${redact(r.stderr).slice(0, 400)}`);
  return { path: realpathSync(path), branch, base };
}

/** Removes one of our worktrees only if it is clean (no --force): owner work is never discarded. */
export async function removeWorktree(projectPath: string, worktreeRoot: string, path: string): Promise<void> {
  if (!isInside(worktreeRoot, path)) throw new HttpError(403, 'not a coding worktree');
  const st = await repoStatus(path);
  if (st.changes.length) throw new HttpError(409, 'worktree has uncommitted changes; review or commit them first');
  const r = await git(projectPath, ['worktree', 'remove', path], 60_000);
  if (r.code !== 0) throw new HttpError(409, redact(r.stderr).slice(0, 400));
}

export function dirExists(p: string) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
