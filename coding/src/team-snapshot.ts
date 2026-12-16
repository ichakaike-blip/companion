import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, lstatSync, openSync, readSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

/** Hash only: file contents and diffs never enter team metadata. */
export function checkoutFingerprint(cwd: string): string {
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 15000, env: { ...process.env, GIT_EXTERNAL_DIFF: '', GIT_PAGER: 'cat' } });
  const hash = createHash('sha256');
  hash.update(git('rev-parse', 'HEAD'));
  hash.update(git('diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'));
  hash.update(git('diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', '--'));
  const files = git('ls-files', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean).sort();
  if (files.length > 10000) throw new Error('Too many untracked files to verify review');
  // Bound memory, not checkout size: generated media can easily exceed 64 MiB.
  // Keep the same byte sequence so existing review baselines remain valid.
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (const file of files) {
    const abs = join(cwd, file), stat = lstatSync(abs);
    hash.update(file); hash.update('\0');
    if (stat.isSymbolicLink()) hash.update(readlinkSync(abs));
    else if (stat.isFile()) {
      const fd = openSync(abs, 'r');
      try {
        const before = fstatSync(fd, { bigint: true });
        let length: number;
        while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
          hash.update(buffer.subarray(0, length));
        }
        const after = fstatSync(fd, { bigint: true });
        const current = lstatSync(abs, { bigint: true });
        if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
            after.dev !== current.dev || after.ino !== current.ino || after.size !== current.size ||
            after.mtimeNs !== current.mtimeNs || after.ctimeNs !== current.ctimeNs) {
          throw new Error('Checkout changed while verifying review; retry after file writes finish');
        }
      } finally {
        closeSync(fd);
      }
    }
    else throw new Error('Unsupported untracked file in review');
    hash.update('\0');
  }
  return hash.digest('hex');
}
