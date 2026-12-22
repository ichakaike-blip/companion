import { mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HttpError } from './projects.js';
/**
 * Files sent with a prompt (photos, screenshots, PDFs, text, MP3 and MP4). They are saved inside the session checkout under
 * `.companion-uploads/` (git-ignored through .git/info/exclude, never committed), so every agent can read them
 * with its normal tools without an outside-the-project approval. Images are also passed to agents that accept
 * image input directly; PDFs get a text copy next to them because agents read text, not PDF bytes.
 */
export const UPLOAD_DIR = '.companion-uploads';
export const MAX_FILES = 6;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** JSON body limit for prompts with attachments (base64 is 4/3 of the bytes). */
export const MESSAGE_BODY_LIMIT = Math.ceil(MAX_TOTAL_BYTES * 1.4) + 64 * 1024;
const IMAGE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const TEXTY = /^(text\/[a-z0-9.+-]+|application\/(json|xml|x-yaml|yaml))$/;
export interface SavedAttachment {
  name: string;
  mime: string;
  kind: 'image' | 'pdf' | 'text' | 'audio' | 'video';
  bytes: number;
  /** Relative to the session checkout. */
  path: string;
  abs: string;
  /** Text copy of a PDF, relative to the checkout. */
  textPath?: string;
  pages?: number;
  note?: string;
}
/** Keeps letters, digits, dot, dash and underscore; never a path. */
export function safeName(name: unknown, fallback: string): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 80);
  return clean || fallback;
}
function sniff(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))) return 'image/gif';
  if (b.length >= 5 && b.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  if (b.length >= 3 && b.toString('ascii', 0, 3) === 'ID3') return 'audio/mpeg';
  if (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x06) !== 0) return 'audio/mpeg';
  return null;
}
/** Validates the request's `attachments` array (owner input) and decodes it. Throws 400/413 on bad input. */
export function parseAttachments(v: unknown): Array<{ name: string; mime: string; data: Buffer }> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'attachments must be a list');
  if (v.length > MAX_FILES) throw new HttpError(400, `at most ${MAX_FILES} attachments per message`);
  let total = 0;
  return v.map((a: any, i) => {
    if (!a || typeof a !== 'object' || typeof a.data !== 'string') throw new HttpError(400, `attachment ${i + 1} has no data`);
    if (!/^[A-Za-z0-9+/=\s]*$/.test(a.data)) throw new HttpError(400, `attachment ${i + 1} is not base64`);
    const data = Buffer.from(a.data, 'base64');
    if (!data.length) throw new HttpError(400, `attachment ${i + 1} is empty`);
    if (data.length > MAX_FILE_BYTES) throw new HttpError(413, `attachment ${i + 1} is over ${MAX_FILE_BYTES / 1048576} MB`);
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw new HttpError(413, `attachments are over ${MAX_TOTAL_BYTES / 1048576} MB in total`);
    // The file's own bytes decide images and PDFs; the claimed type only decides plain text.
    const claimed = typeof a.mime === 'string' ? a.mime.toLowerCase().trim() : '';
    const mime = sniff(data) ?? (TEXTY.test(claimed) && !data.includes(0) ? claimed : null);
    if (!mime) throw new HttpError(415, `attachment ${i + 1}: only photos (PNG, JPEG, WebP, GIF), PDFs, MP3, MP4 and text files are accepted`);
    return { name: safeName(a.name, `attachment-${i + 1}`), mime, data };
  });
}
function excludeUploads(cwd: string) {
  try {
    const p = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const file = isAbsolute(p) ? p : resolve(cwd, p);
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!cur.split('\n').includes(`/${UPLOAD_DIR}/`)) {
      mkdirSync(resolve(file, '..'), { recursive: true });
      appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}# Companion Coding uploads (never committed)\n/${UPLOAD_DIR}/\n`);
    }
  } catch {
    /* not a git checkout: nothing to exclude */
  }
}
async function pdfText(data: Buffer): Promise<{ text: string; pages: number } | null> {
  try {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const doc = await getDocumentProxy(new Uint8Array(data));
    const r = await extractText(doc, { mergePages: true });
    return { text: String(r.text ?? ''), pages: r.totalPages };
  } catch {
    return null;
  }
}
/** Writes the files into `<cwd>/.companion-uploads/<stamp>/`. */
export async function saveAttachments(cwd: string, files: Array<{ name: string; mime: string; data: Buffer }>): Promise<SavedAttachment[]> {
  if (!files.length) return [];
  const stamp = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${randomBytes(3).toString('hex')}`;
  const dir = join(cwd, UPLOAD_DIR, stamp);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  excludeUploads(cwd);
  const used = new Set<string>();
  const out: SavedAttachment[] = [];
  for (const f of files) {
    let name = f.name;
    for (let n = 2; used.has(name); n++) name = f.name.replace(/(\.[^.]*)?$/, `-${n}$1`);
    used.add(name);
    const abs = join(dir, name);
    writeFileSync(abs, f.data, { mode: 0o600 });
    const kind: SavedAttachment['kind'] = IMAGE.has(f.mime) ? 'image' : f.mime === 'application/pdf' ? 'pdf' : f.mime === 'audio/mpeg' ? 'audio' : f.mime === 'video/mp4' ? 'video' : 'text';
    const item: SavedAttachment = { name, mime: f.mime, kind, bytes: f.data.length, path: relative(cwd, abs), abs };
    if (kind === 'pdf') {
      const t = await pdfText(f.data);
      if (t && t.text.trim()) {
        const txt = `${abs}.txt`;
        writeFileSync(txt, t.text.slice(0, 400_000), { mode: 0o600 });
        item.textPath = relative(cwd, txt);
        item.pages = t.pages;
      } else {
        item.note = 'no text layer found (scanned PDF?)';
      }
    }
    out.push(item);
  }
  return out;
}
/** The lines appended to the prompt so the agent knows where the files are. */
export function describeAttachments(a: SavedAttachment[]): string {
  if (!a.length) return '';
  const lines = a.map((x) => {
    if (x.kind === 'pdf')
      return x.textPath
        ? `- ${x.path} (PDF, ${x.pages ?? '?'} pages). Its text is in ${x.textPath}; read that file.`
        : `- ${x.path} (PDF; ${x.note ?? 'text could not be extracted'}).`;
    if (x.kind === 'image') return `- ${x.path} (${x.mime} image${''}, also attached to this message)`;
    if (x.kind === 'audio' || x.kind === 'video') return `- ${x.path} (${x.mime} file)`;
    return `- ${x.path} (${x.mime} text file)`;
  });
  return `\n\n[The owner attached ${a.length === 1 ? 'a file' : `${a.length} files`}, saved in this project (git-ignored):\n${lines.join('\n')}]`;
}
