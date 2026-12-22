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
let mcp = [];
let sleeping = false;
let steerText = '';
async function handle(m) {
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize': return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
    case 'session/new': cwd = p.cwd; mcp = p.mcpServers ?? []; return send({ id: m.id, result: { sessionId: 'fake-sess-1' } });
    case 'session/load':
      cwd = p.cwd;
      mcp = p.mcpServers ?? [];
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED HISTORY' } });
      return send({ id: m.id, result: {} });
    case 'session/set_mode': return send({ id: m.id, result: {} });
    case 'session/set_model':
      if (p.modelId === 'bad-model') return send({ id: m.id, error: { code: -32602, message: 'unknown model' } });
      return send({ id: m.id, result: {} });
    case 'session/cancel': cancelled = true; return;
    case 'session/prompt': {
      const text = p.prompt[0].text;
      const sid = p.sessionId;
      // A prompt that arrives while SLEEP runs is a steer: the running turn ends, this one continues the work.
      if (sleeping) {
        if(text === 'REJECT_STEER') return send({id:m.id,error:{code:-32000,message:'Steering rejected by test agent'}});
        steerText = text;
        while (sleeping) await new Promise((r) => setTimeout(r, 20));
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `steered: ${text}` } });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      const images = p.prompt.filter((b) => b.type === 'image');
      if (images.length) update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `IMAGES:${images.length}:${images[0].mimeType}:${images[0].data.length} ` } });
      if (text === 'BACKGROUND') {
        // Like Antigravity with a long command: the turn ends while the command runs; the answer comes later.
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'bg1', title: 'Running: sleep 1', kind: 'execute', status: 'in_progress' });
        setTimeout(() => {
          update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'bg1', status: 'completed' });
          update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background done' } });
        }, 800);
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting. ' } });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (text === 'MCP') {
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `MCP:${JSON.stringify(mcp.map((s) => ({ name: s.name, env: s.env.map((e) => e.name) })))}` } });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (text.startsWith('DELEGATE ')) {
        // Calls the real tool server like an agent would: ask_agent, then print the reply.
        const srv = mcp.find((s) => s.name === 'companion');
        const env = Object.fromEntries(srv.env.map((e) => [e.name, e.value]));
        const toolCall = { toolCallId: 't9', title: 'companion/ask_agent', kind: 'other', rawInput: {}, _meta: { kiro: { toolName: '@companion/ask_agent' } } };
        const perm = await ask('session/request_permission', { sessionId: sid, toolCall, options: [{ optionId: 'allow_once', name: 'Yes', kind: 'allow_once' }, { optionId: 'reject_once', name: 'No', kind: 'reject_once' }] });
        if (perm.result?.outcome?.optionId !== 'allow_once') {
          update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DELEGATE DENIED' } });
          return send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
        const { spawn } = await import('node:child_process');
        const child = spawn(srv.command, srv.args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        const [, agent, ...rest] = text.split(' ');
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_agent', arguments: { agent, prompt: rest.join(' '), wait_seconds: 20 } } }) + '\n');
        while (!out.includes('\n')) await new Promise((r) => setTimeout(r, 20));
        child.kill();
        const res = JSON.parse(out.split('\n')[0]).result;
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `TOOL:${res.isError ? 'error' : 'ok'}\n${res.content[0].text}` } });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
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
        sleeping = true;
        steerText = '';
        for (let n = 0; n < 600 && !cancelled && !steerText; n++) {
          update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } });
          await new Promise((r) => setTimeout(r, 50));
        }
        sleeping = false;
        return send({ id: m.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      }
      for (const part of ['echo: ', text, ' AKIAABCDEFGHIJKLMNOP']) update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
  }
}
