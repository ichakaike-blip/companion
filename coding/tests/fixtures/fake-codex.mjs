// Test double for `codex app-server` (JSON-RPC without the "jsonrpc" field). Invoked as: fake-codex.mjs app-server
// Prompt "RUN <cmd>" asks command approval; anything else streams "codex: <prompt>".
let buf = '';
let nextId = 5000;
const pending = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const ask = (method, params) => new Promise((r) => { const id = nextId++; pending.set(id, r); send({ id, method, params }); });
let interrupted = false;
let steered = '';
let threadSettings = null;

process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === undefined) { pending.get(m.id)?.(m); pending.delete(m.id); continue; }
    void handle(m);
  }
});

async function handle(m) {
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize': return send({ id: m.id, result: { userAgent: 'fake' } });
    case 'initialized': return;
    case 'model/list': return send({ id: m.id, result: { data: [{ id: 'gpt-fake', displayName: 'GPT Fake', isDefault: true, hidden: false }] } });
    case 'thread/start':
    case 'thread/resume':
      threadSettings = p;
      return send({ id: m.id, result: { thread: { id: p.threadId ?? 'thread-1' }, model: p.model, cwd: p.cwd, approvalPolicy: p.approvalPolicy, sandbox: { type: p.sandbox } } });
    case 'turn/interrupt': interrupted = true; return send({ id: m.id, result: {} });
    case 'turn/steer':
      if (p.expectedTurnId !== 'turn-1') return send({ id: m.id, error: { code: -32600, message: 'wrong turn' } });
      steered = `${p.input[0].text}${p.input.length > 1 ? ` +${p.input.length - 1} image` : ''}`;
      return send({ id: m.id, result: { turnId: 'turn-1' } });
    case 'turn/start': {
      const text = p.input[0].text;
      send({ id: m.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } });
      const tid = p.threadId;
      if (text.startsWith('RUN ')) {
        const command = text.slice(4);
        send({ method: 'item/started', params: { threadId: tid, turnId: 'turn-1', item: { type: 'commandExecution', id: 'c1', command, cwd: threadSettings.cwd, status: 'inProgress' } } });
        const r = await ask('item/commandExecution/requestApproval', { threadId: tid, turnId: 'turn-1', itemId: 'c1', command, cwd: threadSettings.cwd, kind: 'command', startedAtMs: Date.now(), environmentId: null });
        const accepted = r.result?.decision === 'accept';
        send({ method: 'item/completed', params: { threadId: tid, turnId: 'turn-1', item: { type: 'commandExecution', id: 'c1', command, cwd: threadSettings.cwd, status: accepted ? 'completed' : 'declined', exitCode: accepted ? 0 : null, aggregatedOutput: accepted ? 'ok' : null } } });
        send({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId: 'turn-1', itemId: 'm1', delta: `decision=${r.result?.decision} sandbox=${threadSettings.sandbox} policy=${threadSettings.approvalPolicy}` } });
        return send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'completed', error: null } } });
      }
      if (text === 'SLEEP') {
        for (let n = 0; n < 600 && !interrupted && !steered; n++) await new Promise((r) => setTimeout(r, 50));
        if (steered) {
          send({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId: 'turn-1', itemId: 'm1', delta: `steered: ${steered}` } });
          return send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'completed', error: null } } });
        }
        return send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'interrupted', error: null } } });
      }
      send({ method: 'item/started', params: { threadId: tid, turnId: 'turn-1', item: { type: 'reasoning', id: 'r1', summary: ['SECRET THOUGHT'], content: [] } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId: 'turn-1', itemId: 'm1', delta: 'codex: ' } });
      send({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId: 'turn-1', itemId: 'm1', delta: text } });
      return send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'completed', error: null } } });
    }
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
  }
}
