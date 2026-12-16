import { RpcPeer } from './rpc.js';
import { BUILD_CMD, type Adapter, type TurnContext, type TurnResult } from './types.js';
import { clip } from '../sanitize.js';
import { writesWithoutAsking } from './policy.js';

/**
 * Codex adapter over `codex app-server` (JSON-RPC on stdio, protocol from `codex app-server generate-ts`).
 * Threads use approvalPolicy "untrusted" and an OS sandbox: read-only in ask mode, workspace-write in edits
 * mode. Command and file-change approval requests are answered by the server policy or the owner.
 */
export class CodexAdapter implements Adapter {
  readonly id = 'codex' as const;
  readonly name = 'Codex';
  constructor(
    private cmd = 'codex',
    private prefixArgs: string[] = [],
  ) {}

  async run(ctx: TurnContext): Promise<TurnResult> {
    const peer = new RpcPeer(this.cmd, [...this.prefixArgs, ...(ctx.runtime?.args ?? []), 'app-server'], { cwd: ctx.cwd, path: ctx.agentPath, jsonrpcField: false, env: ctx.runtime?.env });
    ctx.onProcess(peer.proc);
    const filePaths = new Map<string, string[]>();
    const deltaItems = new Set<string>();
    let lastItem = '';
    const say = (itemId: string, t: string) => {
      // Separate consecutive agent messages (e.g. a preamble and the final answer) with a blank line.
      if (lastItem && itemId !== lastItem) ctx.text('\n\n');
      lastItem = itemId;
      ctx.text(t);
    };
    let threadId = '';
    let turnId = '';
    let cancelled = false;
    let finish!: (r: TurnResult) => void;
    const done = new Promise<TurnResult>((r) => (finish = r));

    const ask = async (kind: string, command: string | null, paths: string[], title: string, detail: string) => {
      if (cancelled || ctx.signal.aborted) return false;
      return ctx.authorize({ kind, command, paths, title, detail });
    };

    peer.onRequest('item/commandExecution/requestApproval', async (p: any) => {
      const cmd = typeof p?.command === 'string' ? p.command : '';
      const detail = clip([`$ ${cmd}`, p?.cwd ? `cwd: ${p.cwd}` : '', p?.reason ? `reason: ${p.reason}` : ''].filter(Boolean).join('\n'), 2000);
      const ok = await ask('execute', cmd, p?.cwd ? [String(p.cwd)] : [], `Run: ${clip(cmd, 120)}`, detail);
      return { decision: ok ? 'accept' : 'decline' };
    });
    peer.onRequest('item/fileChange/requestApproval', async (p: any) => {
      const paths = [...(filePaths.get(p?.itemId) ?? [])];
      if (p?.grantRoot) paths.push(String(p.grantRoot));
      const detail = clip([`files: ${paths.join(', ') || '(not given)'}`, p?.reason ? `reason: ${p.reason}` : '', p?.grantRoot ? `asks for write access under ${p.grantRoot}` : ''].filter(Boolean).join('\n'), 2000);
      const ok = await ask('edit', null, paths, `Change files: ${clip(paths.join(', ') || 'unknown', 120)}`, detail);
      return { decision: ok ? 'accept' : 'decline' };
    });
    // Legacy v1 approval callbacks, in case this server version still emits them.
    peer.onRequest('execCommandApproval', async (p: any) => {
      const cmd = Array.isArray(p?.command) ? p.command.join(' ') : String(p?.command ?? '');
      const ok = await ask('execute', cmd, p?.cwd ? [String(p.cwd)] : [], `Run: ${clip(cmd, 120)}`, clip(`$ ${cmd}\ncwd: ${p?.cwd ?? ''}`, 2000));
      return { decision: ok ? 'approved' : { denied: { rejection: 'Denied by the owner or Companion Coding policy' } } };
    });
    peer.onRequest('applyPatchApproval', async (p: any) => {
      const paths = Object.keys(p?.fileChanges ?? {});
      if (p?.grantRoot) paths.push(String(p.grantRoot));
      const ok = await ask('edit', null, paths, `Change files: ${clip(paths.join(', '), 120)}`, clip(`files: ${paths.join(', ')}`, 2000));
      return { decision: ok ? 'approved' : { denied: { rejection: 'Denied by the owner or Companion Coding policy' } } };
    });
    // Extra sandbox permissions, user-input prompts and MCP elicitations are refused (RpcPeer answers
    // "method not supported"), which Codex treats as a decline.

    peer.onNotification('thread/tokenUsage/updated', (p:any) => {
      if (threadId && p.threadId!==threadId) return;
      ctx.emit('usage',{threadId:p.threadId,model:ctx.model,provider:ctx.runtime?.provider??null,total:p.tokenUsage?.total,last:p.tokenUsage?.last,fromStart:!ctx.agentSessionId||p.threadId!==ctx.agentSessionId});
    });
    peer.onNotification('item/agentMessage/delta', (p: any) => {
      if (p?.turnId && turnId && p.turnId !== turnId) return;
      if (typeof p?.delta === 'string') {
        deltaItems.add(p.itemId);
        say(String(p.itemId), p.delta);
      }
    });
    const onItem = (p: any, phase: 'started' | 'completed') => {
      const it = p?.item ?? {};
      switch (it.type) {
        case 'commandExecution': {
          const status = phase === 'started' ? 'running' : it.status === 'completed' && (it.exitCode ?? 0) === 0 ? 'completed' : String(it.status ?? 'completed');
          const out = phase === 'completed' && typeof it.aggregatedOutput === 'string' ? `\n${it.aggregatedOutput}` : '';
          const exit = phase === 'completed' && it.exitCode !== null && it.exitCode !== undefined ? `\nexit ${it.exitCode}` : '';
          ctx.emit('tool', { id: it.id, title: `$ ${clip(String(it.command ?? ''), 160)}`, status, kind: 'execute', detail: clip(`$ ${it.command}${out}${exit}`, 2000) });
          if (phase === 'completed' && BUILD_CMD.test(String(it.command ?? ''))) ctx.recordRun(String(it.command), status, it.exitCode ?? null, String(it.aggregatedOutput ?? ''));
          break;
        }
        case 'fileChange': {
          const paths = (Array.isArray(it.changes) ? it.changes : []).map((c: any) => String(c.path));
          filePaths.set(it.id, paths);
          const diff = (Array.isArray(it.changes) ? it.changes : []).map((c: any) => `${c.kind?.type ?? c.kind ?? 'update'} ${c.path}\n${c.diff ?? ''}`).join('\n');
          ctx.emit('tool', { id: it.id, title: `Edit ${clip(paths.join(', '), 160)}`, status: phase === 'started' ? 'running' : String(it.status ?? 'completed'), kind: 'edit', detail: clip(diff, 2000) });
          break;
        }
        case 'mcpToolCall':
        case 'dynamicToolCall':
          ctx.emit('tool', { id: it.id, title: `${it.server ?? it.namespace ?? 'tool'}: ${it.tool}`, status: phase === 'started' ? 'running' : String(it.status ?? 'completed'), kind: 'other' });
          break;
        case 'webSearch':
          ctx.emit('tool', { id: it.id, title: `Web search ${clip(String(it.query ?? ''), 120)}`, status: phase === 'started' ? 'running' : 'completed', kind: 'fetch' });
          break;
        case 'agentMessage':
          // Some servers send whole messages without deltas.
          if (phase === 'completed' && !deltaItems.has(it.id) && typeof it.text === 'string' && it.text) say(String(it.id), it.text);
          break;
        default:
          break; // reasoning and other internal items are not shown
      }
    };
    peer.onNotification('item/started', (p) => onItem(p, 'started'));
    peer.onNotification('item/completed', (p) => onItem(p, 'completed'));
    peer.onNotification('error', (p: any) => {
      if (!p?.willRetry) ctx.emit('error', { message: clip(String(p?.error?.message ?? 'Codex error'), 600) });
    });
    peer.onNotification('turn/completed', (p: any) => {
      const t = p?.turn ?? {};
      if (turnId && t.id && t.id !== turnId) return;
      if (t.status === 'interrupted' || cancelled) finish({ status: 'cancelled', stopReason: 'interrupted' });
      else if (t.status === 'failed') finish({ status: 'failed', stopReason: 'failed', error: clip(String(t.error?.message ?? 'turn failed'), 600) });
      else finish({ status: 'completed', stopReason: String(t.status ?? 'completed') });
    });
    peer.exited.then(({ code, signal }) => finish({ status: cancelled ? 'cancelled' : 'failed', error: `codex app-server exited (${signal ?? code})` }));

    const onAbort = () => {
      cancelled = true;
      if (threadId && turnId) peer.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      setTimeout(() => void peer.kill(), 5000).unref();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    try {
      await peer.request('initialize', { clientInfo: { name: 'companion_coding', title: 'Companion Coding', version: '0.1.0' }, capabilities: null });
      peer.notifyPeer('initialized');
      const settings = {
        model: ctx.model,
        ...(ctx.runtime?.provider?.startsWith('amazon-bedrock') ? { serviceTier: 'default' } : {}),
        cwd: ctx.cwd,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: writesWithoutAsking(ctx.mode) ? 'workspace-write' : 'read-only',
      };
      let res: any;
      if (ctx.agentSessionId) {
        try {
          res = await peer.request('thread/resume', { threadId: ctx.agentSessionId, ...settings });
        } catch (e) {
          ctx.emit('tool', { id: 'resume', title: 'Could not resume the earlier Codex thread; starting a new one', status: 'info', detail: clip((e as Error).message, 300) });
        }
      }
      if (!res) res = await peer.request('thread/start', settings);
      threadId = String(res?.thread?.id ?? '');
      if (!threadId) throw new Error('codex returned no thread id');
      ctx.setAgentSessionId(threadId);
      if (res?.model && res.model !== ctx.model) {
        return { status: 'failed', error: `Codex would use model "${res.model}" instead of "${ctx.model}"; not continuing` };
      }
      if (ctx.signal.aborted) return { status: 'cancelled' };
      const input = (text: string, images: Array<{ abs: string }>) => [{ type: 'text', text, text_elements: [] }, ...images.map((im) => ({ type: 'localImage', path: im.abs }))];
      const t: any = await peer.request('turn/start', { threadId, input: input(ctx.prompt, ctx.images ?? []) });
      turnId = String(t?.turn?.id ?? '');
      // Messages sent while this turn runs are added to it (Codex turn/steer), not queued.
      ctx.setSteer?.(async (text, images) => {
        if (!threadId || !turnId || cancelled || ctx.signal.aborted) return false;
        try {
          await peer.request('turn/steer', { threadId, expectedTurnId: turnId, input: input(text, images) });
          return true;
        } catch {
          return false;
        }
      });
      if (ctx.signal.aborted) onAbort();
      return await done;
    } catch (e) {
      if (cancelled || ctx.signal.aborted) return { status: 'cancelled' };
      const tail = peer.stderr().split('\n').filter(Boolean).slice(-3).join(' | ');
      return { status: 'failed', error: clip(`${(e as Error).message}${tail ? ` — ${tail}` : ''}`, 600) };
    } finally {
      ctx.setSteer?.(null);
      ctx.signal.removeEventListener('abort', onAbort);
      await peer.kill(2000);
    }
  }
}
