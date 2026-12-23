import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHarness, type Harness } from './helpers.js';
let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
  await h.bootstrap();
});
afterAll(async () => {
  await h?.close();
});
describe('new projects', () => {
  it('creates a git project with a first commit; it shows up and a session can start in it', async () => {
    const r = await h.call('POST', '/api/projects', { body: { name: 'fresh-app', description: 'A new thing' } });
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ project: { id: 'fresh-app', branch: 'main', dirty: false }, github: null });
    const dir = join(h.cfg.projectsRoot, 'fresh-app');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# fresh-app\n\nA new thing\n');
    expect(execFileSync('git', ['-C', dir, 'log', '--format=%s'], { encoding: 'utf8' }).trim()).toBe('Initial commit');
    const list = (await h.call('GET', '/api/projects')).body.projects.map((p: any) => p.id);
    expect(list).toContain('fresh-app');
    const s = await h.call('POST', '/api/sessions', { body: { project: 'fresh-app', agent: 'antigravity', model: 'gemini-3.8-flash-low' } });
    expect(s.status, s.text).toBe(201);
  });
  it('refuses bad, taken and reserved names, and needs CSRF', async () => {
    for (const name of ['../evil', '.hidden', 'a/b', '', 'x'.repeat(65), 42]) expect((await h.call('POST', '/api/projects', { body: { name } })).status, String(name)).toBe(400);
    expect((await h.call('POST', '/api/projects', { body: { name: 'alpha' } })).status).toBe(409);
    expect((await h.call('POST', '/api/projects', { body: { name: 'cloudflare' } })).status).toBe(409);
    expect((await h.call('POST', '/api/projects', { body: { name: 'sporty' } })).status).toBe(409);
    expect((await h.call('POST', '/api/projects', { body: { name: 'nocsrf' }, headers: { 'x-csrf-token': '' } })).status).toBe(403);
    expect(existsSync(join(h.cfg.projectsRoot, 'nocsrf'))).toBe(false);
  });
});
