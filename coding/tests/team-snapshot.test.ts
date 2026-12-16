import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { closeSync, ftruncateSync, mkdtempSync, openSync, readFileSync, readlinkSync, lstatSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutFingerprint } from '../src/team-snapshot.js';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'team-snapshot-')); roots.push(cwd);
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args]);
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  writeFileSync(join(cwd, 'tracked.txt'), 'original'); git('add', '.'); git('commit', '-qm', 'Initial');
  return { cwd, git };
}
it('hashes over 64 MiB and detects edits beyond the former limit', () => {
  const { cwd } = repo();
  const fd = openSync(join(cwd, 'media.bin'), 'w');
  try { ftruncateSync(fd, 65 * 1024 * 1024); } finally { closeSync(fd); }
  const baseline = checkoutFingerprint(cwd);
  expect(checkoutFingerprint(cwd)).toBe(baseline);
  const edit = openSync(join(cwd, 'media.bin'), 'r+');
  try { writeSync(edit, Buffer.from('changed'), 0, 7, 64 * 1024 * 1024 + 10); } finally { closeSync(edit); }
  expect(checkoutFingerprint(cwd)).not.toBe(baseline);
});
it('retains existing fingerprints for staged, unstaged, untracked and symlink data', () => {
  const { cwd, git } = repo();
  writeFileSync(join(cwd, 'tracked.txt'), 'staged'); git('add', '.');
  writeFileSync(join(cwd, 'tracked.txt'), 'unstaged');
  writeFileSync(join(cwd, 'new.txt'), 'untracked'); symlinkSync('new.txt', join(cwd, 'link'));
  const hash = createHash('sha256');
  hash.update(git('rev-parse', 'HEAD'));
  hash.update(git('diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'));
  hash.update(git('diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', '--'));
  for (const file of git('ls-files', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean).sort()) {
    const abs = join(cwd, file);
    hash.update(file); hash.update('\0');
    hash.update(lstatSync(abs).isSymbolicLink() ? readlinkSync(abs) : readFileSync(abs)); hash.update('\0');
  }
  expect(checkoutFingerprint(cwd)).toBe(hash.digest('hex'));
});
