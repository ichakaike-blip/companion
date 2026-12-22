import { HttpError } from '../projects.js';
import { RpcPeer } from './rpc.js';
import { BUILD_CMD, type Adapter, type TurnContext, type TurnResult } from './types.js';
import { clip, redact } from '../sanitize.js';
import { readFileSync } from 'node:fs';

/** Pulls a short human-readable detail out of an ACP tool call / update. */
export function acpToolDetail(u: any): string {
  const parts: string[] = [];
  const raw = u?.rawInput;
  if (raw && typeof raw === 'object') {
    const cmd = raw.command ?? raw.CommandLine ?? raw.cmd;
    if (typeof cmd === 'string') parts.push(`$ ${cmd}`);
    const p = raw.path ?? raw.Path ?? raw.file_path ?? raw.AbsolutePath ?? raw.TargetFile;
    if (typeof p === 'string') parts.push(p);
  }
  for (const c of Array.isArray(u?.content) ? u.content : []) {
    if (c?.type === 'content' && typeof c.content?.text === 'string') parts.push(c.content.text);
    else if (c?.type === 'diff') parts.push(`diff ${c.path ?? ''}\n${typeof c.newText === 'string' ? c.newText : ''}`);
  }
  return clip(parts.join('\n'), 2000);
}

export function acpPaths(u: any): string[] {
  const out: string[] = [];
  for (const l of Array.isArray(u?.locations) ? u.locations : []) if (typeof l?.path === 'string') out.push(l.path);
  const raw = u?.rawInput;
  if (raw && typeof raw === 'object') {
    for (const k of ['path', 'Path', 'file_path', 'AbsolutePath', 'TargetFile', 'destination', 'source', 'cwd', 'working_dir', 'workingDirectory', 'Cwd']) if (typeof raw[k] === 'string') out.push(raw[k]);
    if (Array.isArray(raw.operations)) for (const op of raw.operations) if (typeof op?.path === 'string') out.push(op.path);
  }
  for (const c of Array.isArray(u?.content) ? u.content : []) if (c?.type === 'diff' && typeof c.path === 'string') out.push(c.path);
  return [...new Set(out)];
}

/** Normalises ACP tool kinds (and Kiro's tool names when the kind is missing) to policy kinds. */
export function acpKind(kind: unknown, toolName?: string): string {
  // Companion's own "ask another agent" tools (mcp-delegate.ts), whatever kind the CLI labels them with.
  if (/(^|[\/_@ ])ask_agent\b/.test(toolName ?? '')) return 'delegate';
  if (/(^|[\/_@ ])agent_status\b/.test(toolName ?? '')) return 'delegate_status';
  if (typeof kind === 'string' && kind) return kind === 'switch_mode' ? 'other' : kind;
  const n = (toolName ?? '').toLowerCase();
  if (/shell|bash|exec|command|terminal/.test(n)) return 'execute';
  if (/write|edit|replace|create|patch/.test(n)) return 'edit';
  if (/read|view|glob|grep|search|list|find/.test(n)) return 'read';
  if (/fetch|web|url|http/.test(n)) return 'fetch';
  return 'other';
}

/**
 * Agent Client Protocol (https://agentclientprotocol.com) adapter. Kiro (`kiro-cli acp`) and Antigravity
 * (`agy acp`) both speak it. No trust/skip-permission flags are passed, so every tool call the CLI does not
 * consider safe arrives as `session/request_permission`, and the answer comes from the server policy or the owner.
 */
export class AcpAdapter implements Adapter {
  constructor(
    readonly id: 'kiro' | 'antigravity' | 'cursor',
    readonly name: string,
    private cmd: string,
    private args: string[],
    /** Agent takes a new session/prompt while a turn runs and folds it in (Antigravity "Send Immediately"). */
    private steerByPrompt = false,
  ) {}

  async run(ctx: TurnContext): Promise<TurnResult> {
    const peer = new RpcPeer(this.cmd, [...this.args, ...(ctx.runtime?.args ?? [])], { cwd: ctx.cwd, path: ctx.agentPath, env: ctx.runtime?.env });
    ctx.onProcess(peer.proc);
    const kinds = new Map<string, { kind: string; title: string; command?: string }>();
    let sessionId = '';
    let replaying = false;
    let cancelled = false;
    // Antigravity ends a turn while a long command keeps running and writes its answer when the command
    // finishes, outside any turn. Open tool calls and the time of the last update tell when it is really done.
    const openTools = new Set<string>();
    let lastActivity = Date.now();

    peer.onRequest('session/request_permission', async (p: any) => {
      const tc = p?.toolCall ?? {};
      const known = kinds.get(tc.toolCallId) ?? { kind: 'other', title: '' };
      const toolName = tc?._meta?.kiro?.toolName ?? tc?.name ?? p?._meta?.kiro?.toolName;
      const kind = acpKind(tc.kind ?? (known.kind !== 'other' ? known.kind : undefined), toolName ?? known.title);
      const raw = tc.rawInput ?? {};
      const command = typeof raw.command === 'string' ? raw.command : typeof raw.CommandLine === 'string' ? raw.CommandLine : known.command;
      const options: any[] = Array.isArray(p?.options) ? p.options : [];
      const allow = options.find((o) => o.kind === 'allow_once');
      const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
      if (cancelled || ctx.signal.aborted) return { outcome: { outcome: 'cancelled' } };
      const ok = await ctx.authorize({
        kind,
        command: command ?? null,
        paths: acpPaths(tc),
        title: String(tc.title ?? known.title ?? toolName ?? 'Tool call'),
        detail: acpToolDetail(tc),
      });
      if (ctx.signal.aborted) return { outcome: { outcome: 'cancelled' } };
      // Never pick allow_always: the agent's own "always" scope (e.g. the whole tool) is broader than the exact
      // scope the owner approved. "Always approve" is remembered by the server (grants.ts), which answers each
      // later matching request with allow_once again.
      const chosen = ok ? allow : reject;
      if (!chosen) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
    });
    // We advertise no fs/terminal client capabilities; anything else gets "method not supported".

    peer.onNotification('session/update', (p: any) => {
      if (replaying || (sessionId && p?.sessionId !== sessionId)) return;
      const u = p?.update ?? {};
      lastActivity = Date.now();
      if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        if (u.status === 'completed' || u.status === 'failed') openTools.delete(u.toolCallId);
        else if (u.status === 'in_progress') openTools.add(u.toolCallId);
      }
      switch (u.sessionUpdate) {
        case 'agent_message_chunk':
          if (u.content?.type === 'text' && typeof u.content.text === 'string') ctx.text(u.content.text);
          break;
        case 'tool_call': {
          const toolName = u?._meta?.kiro?.toolName ?? u?.name;
          const kind = acpKind(u.kind, toolName);
          const command = typeof u.rawInput?.command === 'string' ? u.rawInput.command : undefined;
          kinds.set(u.toolCallId, { kind, title: String(u.title ?? toolName ?? ''), command });
          ctx.emit('tool', { id: u.toolCallId, title: String(u.title ?? toolName ?? 'Tool'), status: u.status ?? 'running', kind, detail: acpToolDetail(u) });
          break;
        }
        case 'tool_call_update': {
          if (!u.status) break; // partial content updates are folded into the final one
          const k = kinds.get(u.toolCallId);
          const title = String(u.title ?? k?.title ?? 'Tool');
          ctx.emit('tool', { id: u.toolCallId, title, status: u.status, kind: k?.kind, detail: acpToolDetail(u) });
          const cmd = k?.command ?? (typeof u.rawInput?.command === 'string' ? u.rawInput.command : undefined);
          if (cmd && BUILD_CMD.test(cmd) && (u.status === 'completed' || u.status === 'failed')) ctx.recordRun(cmd, u.status, null, acpToolDetail(u));
          break;
        }
        case 'plan':
          if (Array.isArray(u.entries))
            ctx.emit('tool', { id: 'plan', title: 'Plan', status: 'info', detail: clip(u.entries.map((e: any) => `${e.status === 'completed' ? '✓' : '•'} ${e.content}`).join('\n'), 2000) });
          break;
        default:
          break; // thoughts, usage, commands, mode/config updates: not shown
      }
    });

    const onAbort = () => {
      cancelled = true;
      if (sessionId) peer.notifyPeer('session/cancel', { sessionId });
      setTimeout(() => void peer.kill(), 5000).unref();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const init: any = await peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'companion-coding', version: '0.1.0' },
      });
      const canLoad = Boolean(init?.agentCapabilities?.loadSession);
      const canImage = Boolean(init?.agentCapabilities?.promptCapabilities?.image);
      const mcpServers = ctx.mcpServers ?? [];
      let modelConfig: string | undefined;
      if (ctx.agentSessionId && canLoad) {
        replaying = true;
        try {
          const loaded:any = await peer.request('session/load', { sessionId: ctx.agentSessionId, cwd: ctx.cwd, mcpServers });
          modelConfig = loaded?.configOptions?.find((c:any)=>c.category==='model'||c.id==='model')?.id;
          sessionId = ctx.agentSessionId;
        } catch (e) {
          ctx.emit('tool', { id: 'resume', title: 'Could not resume the earlier conversation; starting a new one', status: 'info', detail: clip((e as Error).message, 300) });
        } finally {
          replaying = false;
        }
      } else if (ctx.agentSessionId) {
        ctx.emit('tool', { id: 'resume', title: `${this.name} does not support resuming over ACP; this turn starts a new conversation`, status: 'info' });
      }
      if (!sessionId) {
        const s: any = await peer.request('session/new', { cwd: ctx.cwd, mcpServers });
        modelConfig = s?.configOptions?.find((c:any)=>c.category==='model'||c.id==='model')?.id;
        sessionId = String(s?.sessionId ?? '');
        if (!sessionId) throw new Error('agent returned no session id');
      }
      ctx.setAgentSessionId(sessionId);
      if (this.id === 'cursor') {
        // Cursor can edit files without issuing an ACP permission request in agent mode.
        await peer.request('session/set_mode', { sessionId, modeId: ctx.mode === 'ask' ? 'ask' : 'agent' });
      }
      try {
        if (this.id === 'cursor' && modelConfig) await peer.request('session/set_config_option',{sessionId,configId:modelConfig,value:ctx.model});
        else await peer.request('session/set_model', { sessionId, modelId: ctx.model });
      } catch (e) {
        // No silent fallback to another model.
        return { status: 'failed', error: `${this.name} rejected model "${ctx.model}": ${clip((e as Error).message, 300)}` };
      }
      if (ctx.signal.aborted) return { status: 'cancelled' };
      const prompt: any[] = [{ type: 'text', text: ctx.prompt }];
      // Images go to the model directly when the agent accepts them; the prompt text also names their paths.
      if (canImage) for (const im of ctx.images ?? []) prompt.push({ type: 'image', mimeType: im.mime, data: readFileSync(im.abs).toString('base64') });
      // Steering: a message sent mid-turn goes to the same running agent as another session/prompt. Antigravity
      // ends the current turn and continues the work with the message. The job ends when the last prompt ends.
      const extra: Promise<any>[] = [];
      if (this.steerByPrompt)
        ctx.setSteer?.(async (text, images) => {
          if (cancelled || ctx.signal.aborted) return false;
          const p: any[] = [{ type: 'text', text }];
          if (canImage) for (const im of images) p.push({ type: 'image', mimeType: im.mime, data: readFileSync(im.abs).toString('base64') });
          const delivery = peer.request('session/prompt', { sessionId, prompt: p });
          // ACP resolves only when a turn finishes. Catch prompt refusals before
          // recording delivery, and never let a rejected addition fail the original turn.
          let pending=true;
          const failure='Message not delivered. AGY may be waiting for approval or an answer. Check Activity and retry.';
          const guarded=delivery.catch(()=>{
            if(!pending && !ctx.signal.aborted)ctx.emit('error',{message:failure});
            return null;
          });
          extra.push(guarded);
          const result=await Promise.race([guarded,new Promise(resolve=>setTimeout(resolve,400))]);
          pending=false;
          if(result===null)throw new HttpError(409,failure);
          return true;
        });
      let r: any = await peer.request('session/prompt', { sessionId, prompt });
      let awaited = 0;
      while (awaited < extra.length) r = (await extra[awaited++]) ?? r;
      if (this.steerByPrompt) {
        // Done when every prompt has ended, no command is still running and nothing has arrived for 3 s. A command
        // that reports nothing for 20 minutes is given up on (the job's own 2-hour limit still applies).
        const idle = () => Date.now() - lastActivity;
        while (!cancelled && !ctx.signal.aborted && (awaited < extra.length || (openTools.size > 0 && idle() < 20 * 60_000) || idle() < 3000)) {
          if (awaited < extra.length) r = (await extra[awaited++]) ?? r;
          else await new Promise((res) => setTimeout(res, 250));
        }
      }
      ctx.setSteer?.(null);
      const stop = String(r?.stopReason ?? 'end_turn');
      if (stop === 'cancelled' || cancelled) return { status: 'cancelled', stopReason: stop };
      if (stop === 'refusal') return { status: 'failed', stopReason: stop, error: 'the model refused this request' };
      return { status: 'completed', stopReason: stop };
    } catch (e) {
      if (cancelled || ctx.signal.aborted) return { status: 'cancelled' };
      const tail = peer.stderr().split('\n').filter(Boolean).slice(-3).join(' | ');
      const rpc = (e as {data?:{code?:number;data?:unknown}}).data;
      const diagnostic = rpc ? JSON.stringify({code:rpc.code,data:rpc.data},(key,value) =>
        /token|password|secret|authorization|cookie|private.key|api.key|prompt|headers/i.test(key) ? '[redacted]' : value) : '';
      return {status:'failed',error:clip(redact([(e as Error).message,diagnostic,tail].filter(Boolean).join(' — ')),2000)};
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      await peer.kill(2000);
    }
  }
}
