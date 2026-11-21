// Test double for an ACP agent (kiro-cli acp / agy acp). Speaks newline-delimited JSON-RPC on stdio.
// Behaviour is chosen by the prompt text: "WRITE <file>" asks permission to write, then writes if allowed;
// "SLEEP" streams slowly until cancelled; anything else replies "echo: <prompt>".
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

let buf = '';
let nextId = 1000;
const pending = new Map();
let cancelled = false;
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const ask = (method, params) => new Promise((r) => { const id = String(nextId++); pending.set(id, r); send({ id, method, params }); });

process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === undefined) { pending.get(String(m.id))?.(m); pending.delete(String(m.id)); continue; }
    void handle(m);
  }
});

let cwd = '';
async function handle(m) {
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize': return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    case 'session/new': cwd = p.cwd; return send({ id: m.id, result: { sessionId: 'fake-sess-1' } });
    case 'session/load':
      cwd = p.cwd;
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED HISTORY' } });
      return send({ id: m.id, result: {} });
    case 'session/set_model':
      if (p.modelId === 'bad-model') return send({ id: m.id, error: { code: -32602, message: 'unknown model' } });
      return send({ id: m.id, result: {} });
    case 'session/cancel': cancelled = true; return;
    case 'session/prompt': {
      const text = p.prompt[0].text;
      const sid = p.sessionId;
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'SECRET THOUGHT' } });
      if (text.startsWith('WRITE ')) {
        const file = text.slice(6).trim();
        const toolCall = { toolCallId: 't1', title: `Write ${file}`, kind: 'edit', rawInput: { path: join(cwd, file) }, locations: [{ path: join(cwd, file) }] };
        update(sid, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
        const r = await ask('session/request_permission', { sessionId: sid, toolCall, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] });
        const ok = r.result?.outcome?.optionId === 'yes';
        if (ok) writeFileSync(join(cwd, file), 'hello\n');
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: ok ? 'completed' : 'failed' });
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ok ? 'WROTE' : 'DENIED' } });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (text.startsWith('RUN ')) {
        const command = text.slice(4);
        const toolCall = { toolCallId: 't2', title: `Running: ${command}`, rawInput: { command }, _meta: { kiro: { toolName: 'shell' } } };
        update(sid, { sessionUpdate: 'tool_call', ...toolCall, kind: 'execute' });
        const r = await ask('session/request_permission', { sessionId: sid, toolCall, options: [{ optionId: 'allow_once', name: 'Yes', kind: 'allow_once' }, { optionId: 'reject_once', name: 'No', kind: 'reject_once' }] });
        const outcome = r.result?.outcome;
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `OUTCOME ${outcome?.outcome}:${outcome?.optionId ?? ''}` } });
        return send({ id: m.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      }
      if (text === 'SLEEP') {
        for (let n = 0; n < 600 && !cancelled; n++) {
          update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } });
          await new Promise((r) => setTimeout(r, 50));
        }
        return send({ id: m.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      }
      for (const part of ['echo: ', text, ' AKIAABCDEFGHIJKLMNOP']) update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
  }
}
