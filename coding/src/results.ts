import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import type { Store } from './db.js';
import { isInside } from './projects.js';
import { clip, redact } from './sanitize.js';

/** Only these file types are ever served. Text is redacted before sending. */
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.apk': 'application/vnd.android.package-archive',
  '.txt': 'text/plain; charset=utf-8',
};
const MAX_BYTES: Record<string, number> = { '.apk': 300 * 1024 * 1024, '.txt': 512 * 1024 };
const DEFAULT_MAX = 20 * 1024 * 1024;
/** Names that are never served even with an allowed extension. */
const BLOCK = /(secret|token|credential|password|oauth|keystore|\.env|id_rsa|id_ed25519|private|logcat|raw-?log|restoration)/i;
/** Directories under the reports dir that hold raw logs. */
const RAW_DIRS = new Set(['raw-logs', 'logs', 'evidence', 'backend']);

export interface Artifact {
  id: string;
  label: string;
  mime: string;
  url: string;
  size: number;
}
export interface Result {
  id: string;
  title: string;
  status: string;
  summary: string;
  artifacts: Artifact[];
  source: 'report' | 'run' | 'session';
  ts?: string;
}

const idFor = (abs: string) => 'a' + createHash('sha256').update(abs).digest('hex').slice(0, 24);

/**
 * Results view: real build/test outcomes from the setup reports, commands recorded from agent jobs and
 * terminal runs, and images/APKs those produced. Files are served only from an id map built here.
 */
export class Results {
  private files = new Map<string, { abs: string; root: string; mime: string; text: boolean }>();

  constructor(
    private store: Store,
    private reportsDir: string,
    private sessionCwds: () => Array<{ id: string; cwd: string; title: string; project: string }>,
  ) {}

  private register(abs: string, root: string, label: string): Artifact | null {
    const ext = extname(abs).toLowerCase();
    const mime = MIME[ext];
    if (!mime || BLOCK.test(relative(root, abs))) return null;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return null;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > (MAX_BYTES[ext] ?? DEFAULT_MAX)) return null;
    const id = idFor(abs);
    this.files.set(id, { abs, root, mime, text: ext === '.txt' });
    return { id, label, mime: mime.split(';')[0]!, url: `/api/artifacts/${id}`, size: st.size };
  }

  /** Images, APKs and *summary*.txt under build-artifacts, skipping raw log folders. Depth-limited, no symlinks. */
  private scanArtifacts(dir: string, root: string, depth = 0, out: Artifact[] = []): Artifact[] {
    if (depth > 4) return out;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return out;
    }
    for (const n of names) {
      const p = join(dir, n);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!RAW_DIRS.has(n) || n === 'logs') this.scanArtifacts(p, root, depth + 1, out);
        continue;
      }
      const ext = extname(n).toLowerCase();
      if (ext === '.txt' && !/summary/i.test(n)) continue;
      const a = this.register(p, root, relative(root, p));
      if (a) out.push(a);
    }
    return out;
  }

  list(): Result[] {
    this.files.clear();
    const results: Result[] = [];
    const root = this.reportsDir;
    let reports: string[] = [];
    try {
      reports = readdirSync(root).filter((n) => /(builds|coding-integration|coding-web-ui|coding-flutter-ui)\.txt$/.test(n)).sort();
    } catch {}
    const art = existsSync(join(root, 'build-artifacts')) ? this.scanArtifacts(join(root, 'build-artifacts'), root) : [];
    for (const n of reports) {
      const abs = join(root, n);
      let text = '';
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const lines = text.split('\n').filter((l) => /\b(PASS|FAIL(ED)?|BLOCKED|exit=\d+)\b/.test(l)).map((l) => l.trim());
      const failed = lines.some((l) => /\b(FAIL(ED)?|BLOCKED)\b/.test(l) && !/\b0 fail/i.test(l));
      const exitFile = join(root, n.replace(/\.txt$/, '.exit'));
      let exit: string | null = null;
      try {
        exit = readFileSync(exitFile, 'utf8').trim();
      } catch {}
      const status = failed || (exit !== null && exit !== '0') ? 'failed' : lines.length ? 'passed' : 'info';
      const key = n.includes('gobent') ? 'gobent' : n.includes('companion') ? 'companion' : n.includes('coding') ? 'coding' : '';
      const related = art.filter((a) => (key === 'gobent' ? a.label.includes('gobent') : key === 'companion' ? /apks\/companion|screenshots\/companion/.test(a.label) : key === 'coding' ? a.label.includes('coding') : false));
      const self = this.register(abs, root, n);
      results.push({
        id: `report:${n}`,
        title: n.replace(/\.txt$/, '').replace(/-/g, ' '),
        status,
        summary: redact(clip(lines.slice(0, 40).join('\n') || text.split('\n').slice(0, 8).join('\n'), 4000)) + (exit !== null ? `\nexit code file: ${exit}` : ''),
        artifacts: [...(self ? [self] : []), ...related],
        source: 'report',
      });
    }
    for (const r of this.store.listRuns(50)) {
      results.push({ id: `run:${r.id}`, title: r.command, status: r.status === 'completed' && (r.exit_code ?? 0) === 0 ? 'passed' : r.status, summary: clip(r.output_tail, 1500), artifacts: [], source: 'run', ts: r.ts });
    }
    // Images an agent produced in a session checkout (e.g. emulator screenshots).
    for (const s of this.sessionCwds().slice(0, 20)) {
      const imgs: Artifact[] = [];
      this.scanImages(s.cwd, s.cwd, 0, imgs);
      if (imgs.length) results.push({ id: `session:${s.id}`, title: `Screenshots in ${s.project}: ${s.title}`, status: 'info', summary: `${imgs.length} image(s) created or changed in this session's checkout`, artifacts: imgs.slice(0, 20), source: 'session' });
    }
    return results;
  }

  /** Untracked or modified image files only: listed via git is costly, so walk shallowly and match by mtime vs session. */
  private scanImages(dir: string, root: string, depth: number, out: Artifact[]) {
    if (depth > 3 || out.length >= 20) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n.startsWith('.') || n === 'node_modules' || n === 'build' || n === 'dist') continue;
      const p = join(dir, n);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) this.scanImages(p, root, depth + 1, out);
      else if (/^(screenshots?|artifacts?)$/i.test(basename(dir)) && /\.(png|jpe?g|webp)$/i.test(n) && Date.now() - st.mtimeMs < 7 * 86400_000) {
        const a = this.register(p, root, relative(root, p));
        if (a) out.push(a);
      }
    }
  }

  /** Resolves an artifact id from the last listing; re-validates the path on every read. */
  resolve(id: string): { abs: string; mime: string; text: boolean; name: string } | null {
    if (!/^a[0-9a-f]{24}$/.test(id)) return null;
    if (!this.files.has(id)) this.list();
    const f = this.files.get(id);
    if (!f) return null;
    try {
      const real = realpathSync(f.abs);
      if (real !== f.abs || !isInside(realpathSync(f.root), real)) return null;
      const st = lstatSync(real);
      if (!st.isFile()) return null;
    } catch {
      return null;
    }
    return { abs: f.abs, mime: f.mime, text: f.text, name: basename(f.abs) };
  }
}
