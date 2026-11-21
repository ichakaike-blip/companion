import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

// The browser helper is a plain script; run it in a sandbox and use a tiny element factory instead of the DOM.
const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'approval-ui.js'), 'utf8');
const sandbox: any = {};
runInNewContext(src, sandbox);
const UI = sandbox.CodingApprovalUI;

type Node = { tag: string; attrs: Record<string, any>; children: Node[]; appendChild(c: Node): void };
const el = (tag: string, attrs: Record<string, any> = {}, children?: any): Node => {
  const n: Node = { tag, attrs, children: [], appendChild: (c) => void n.children.push(c) };
  for (const c of Array.isArray(children) ? children : children ? [children] : []) if (c) n.children.push(c);
  return n;
};
const all = (n: Node, tag: string): Node[] => [...(n.tag === tag ? [n] : []), ...n.children.flatMap((c) => all(c, tag))];
const texts = (n: Node): string => [n.attrs.text ?? '', ...n.children.map(texts)].join(' ');

const remembered = { id: 'a1', session_id: 's1', status: 'pending', kind: 'execute', risk: 'medium', title: 'Run npm test', scope: { rememberable: true, label: 'Agent command exactly `npm test` in the session folder', reason: '' } };
const onceOnly = { id: 'a2', session_id: 's1', status: 'pending', kind: 'execute', risk: 'high', title: 'Run git push', scope: { rememberable: false, label: '', reason: 'irreversible, external or credential-touching commands can only be approved once' } };

describe('web approval card', () => {
  it('offers Approve once, Always approve for this session (with the exact scope) and Deny', () => {
    const decided: string[] = [];
    const card = UI.buildApprovalCard(el, remembered, { busy: false, onDecide: (d: string) => decided.push(d) });
    const buttons = all(card, 'button');
    expect(buttons.map((b) => b.attrs.text)).toEqual(['Approve once', 'Always approve for this session', 'Deny']);
    expect(texts(card)).toContain('Always approve covers only: Agent command exactly `npm test` in the session folder, in this session');
    expect(texts(card)).toContain('agent is still answered "allow once"');
    for (const b of buttons) b.attrs.onClick();
    expect(decided).toEqual(['approve', 'always', 'deny']);
  });

  it('hides Always approve when the server says the action is approve-once only, and explains why', () => {
    const card = UI.buildApprovalCard(el, onceOnly, { busy: false, onDecide: () => {} });
    expect(all(card, 'button').map((b) => b.attrs.text)).toEqual(['Approve once', 'Deny']);
    expect(texts(card)).toContain('Approve once only: irreversible');
  });

  it('disables every button while a decision is in flight and shows decided outcomes honestly', () => {
    const busy = UI.buildApprovalCard(el, remembered, { busy: true, onDecide: () => {} });
    expect(all(busy, 'button').every((b) => b.attrs.disabled === true)).toBe(true);
    const auto = UI.buildApprovalCard(el, { ...remembered, status: 'approved', decision: 'grant' }, {});
    expect(all(auto, 'button')).toHaveLength(0);
    expect(texts(auto)).toContain('Approved automatically by your remembered approval');
    expect(UI.outcomeText({ status: 'approved', decision: 'once' })).toBe('Approved once.');
    expect(UI.outcomeText({ status: 'denied', decision: 'deny' })).toBe('Denied.');
  });
});

describe('web approval API calls', () => {
  it('posts the decision with the session binding and ignores a double submit while the first is in flight', async () => {
    const calls: Array<[string, any]> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const actions = UI.createActions(async (path: string, body: any) => {
      calls.push([path, body]);
      await gate;
    });
    const p1 = actions.decide('a1', 'always', 's1');
    expect(actions.busy('a1')).toBe(true);
    const p2 = await actions.decide('a1', 'always', 's1');
    expect(p2).toEqual({ skipped: true });
    release();
    expect(await p1).toEqual({ ok: true });
    expect(actions.busy('a1')).toBe(false);
    expect(calls).toEqual([['/api/approvals/a1', { decision: 'always', session_id: 's1' }]]);
    expect(() => actions.decide('a1', 'yes', 's1')).toThrow();
  });

  it('lists remembered approvals with Revoke, which posts once to the revoke endpoint', async () => {
    const calls: Array<[string, any]> = [];
    const actions = UI.createActions(async (path: string, body: any) => void calls.push([path, body]));
    const revoked: string[] = [];
    const grants = [{ id: 'g1', label: 'Agent command exactly `npm test` in the session folder', uses: 2 }];
    const section = UI.buildGrantsSection(el, grants, { busy: actions.busy, onRevoke: (id: string) => revoked.push(id) });
    const btn = all(section, 'button');
    expect(btn).toHaveLength(1);
    expect(btn[0]!.attrs['aria-label']).toBe('Revoke: Agent command exactly `npm test` in the session folder');
    expect(texts(section)).toContain('used 2×');
    btn[0]!.attrs.onClick();
    expect(revoked).toEqual(['g1']);
    const first = actions.revoke('g1', 's1');
    expect(await actions.revoke('g1', 's1')).toEqual({ skipped: true });
    await first;
    expect(calls).toEqual([['/api/grants/g1/revoke', { session_id: 's1' }]]);
    const empty = UI.buildGrantsSection(el, [], {});
    expect(texts(empty)).toContain('Allow edits mode is separate and never covers commands');
  });
});

describe('web client wiring', () => {
  it('index.html loads the helper before app.js, labels modes honestly, and app.js uses the helper', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    expect(html.indexOf('/approval-ui.js')).toBeGreaterThan(0);
    expect(html.indexOf('/approval-ui.js')).toBeLessThan(html.indexOf('/app.js'));
    expect(html).toContain('Allow edits (commands still ask)');
    const app = readFileSync(join(root, 'app.js'), 'utf8');
    expect(app).toContain('CodingApprovalUI.buildApprovalCard');
    expect(app).toContain('CodingApprovalUI.buildGrantsSection');
    expect(app).toContain("ev.type === 'grants'");
  });
});
