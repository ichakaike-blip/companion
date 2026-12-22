/**
 * Stdio MCP server given to Kiro and Antigravity turns: tools to hand work to another coding agent on this VM.
 * It only forwards to the Companion Coding service on loopback, with a token bound to the calling job, which
 * stops working when that job ends. The other agent's actions go through the same approvals and mode.
 */
import { createInterface } from 'node:readline';

const BASE = process.env.COMPANION_DELEGATE_URL ?? 'http://127.0.0.1:4517';
const JOB = process.env.COMPANION_DELEGATE_JOB ?? '';
const TOKEN = process.env.COMPANION_DELEGATE_TOKEN ?? '';
const AGENTS = (process.env.COMPANION_DELEGATE_AGENTS ?? 'antigravity,codex,kiro').split(',').filter(Boolean);

const TOOLS = [
  {
    name: 'ask_agent',
    description:
      (process.env.COMPANION_TEAM_REVIEW ? 'Team Codex is for independent review only. Calling it schedules a review after your turn ends. Do not wait for it. For the executor, omit model to inherit current settings. ' : '') +
      `Hand a task to another coding agent working in this same project on this machine (${AGENTS.join(', ')}). ` +
      'It starts a new session for that agent with your instructions, waits up to wait_seconds, and returns its reply. ' +
      'Its file edits and commands follow the same approval rules as yours. If it is still working, call agent_status with the returned session id.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: AGENTS, description: 'Which agent to ask.' },
        model: { type: 'string', description: 'Explicit model ID for this worker; team runs use the selected executor model.' },
        prompt: { type: 'string', description: 'Complete instructions; the other agent does not see this conversation.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 600, description: 'How long to wait for it to finish (default 90).' },
      },
      required: ['agent', 'prompt'],
    },
  },
  {
    name: 'agent_status',
    description: 'Check on, or wait for, an agent started with ask_agent. Returns its status and latest reply.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'The session id ask_agent returned.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 600, description: 'How long to wait for it to finish (default 90).' },
      },
      required: ['session_id'],
    },
  },
];

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-delegate-job': JOB, 'x-delegate-token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j;
}

function describe(r: any): string {
  if(r.status==='scheduled') return r.reply;
  const lines = [`session_id: ${r.session_id}`, `agent: ${r.agent}`, `status: ${r.status}`];
  if (r.pending_approvals?.length) lines.push(`waiting for the owner to approve: ${r.pending_approvals.join('; ')}`);
  if (r.error) lines.push(`error: ${r.error}`);
  lines.push('', r.reply ? `reply:\n${r.reply}` : 'reply: (nothing yet)');
  if (r.status === 'running' || r.status === 'queued') lines.push('', 'Still working: call agent_status with this session_id to wait for it.');
  return lines.join('\n');
}

const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m: any;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined) return; // notifications (initialized, cancelled)
  const ok = (result: unknown) => send({ jsonrpc: '2.0', id: m.id, result });
  try {
    switch (m.method) {
      case 'initialize':
        return ok({ protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'companion', version: '0.1.0' } });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'tools/call': {
        const a = m.params?.arguments ?? {};
        const wait = Math.max(0, Math.min(600, Number.isFinite(a.wait_seconds) ? Number(a.wait_seconds) : 90));
        try {
          const r =
            m.params?.name === 'ask_agent'
              ? await call('POST', '/internal/delegate', { agent: a.agent, model: a.model, prompt: a.prompt, wait_seconds: wait })
              : m.params?.name === 'agent_status'
                ? await call('GET', `/internal/delegate/${encodeURIComponent(String(a.session_id ?? ''))}?wait=${wait}`)
                : null;
          if (!r) return ok({ content: [{ type: 'text', text: `unknown tool ${m.params?.name}` }], isError: true });
          return ok({ content: [{ type: 'text', text: describe(r) }], isError: r.status === 'failed' });
        } catch (e) {
          return ok({ content: [{ type: 'text', text: `Could not reach the other agent: ${(e as Error).message}` }], isError: true });
        }
      }
      default:
        return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
    }
  } catch (e) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: (e as Error).message } });
  }
});
