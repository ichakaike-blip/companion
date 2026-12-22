import type { ChildProcess } from 'node:child_process';
import type { PermissionMode } from '../db.js';
import type { ActionRequest } from './policy.js';

/** What an adapter gets for one job (one prompt turn). */
export interface TurnContext {
  /** Team-only launch configuration; absent for individual sessions. */
  runtime?: { args?: string[]; env?: NodeJS.ProcessEnv; provider?: string };
  sessionId: string;
  jobId: string;
  cwd: string;
  model: string;
  mode: PermissionMode;
  prompt: string;
  /** Images sent with the prompt (also described in the prompt text with their paths in the checkout). */
  images?: Array<{ mime: string; abs: string }>;
  /** Extra tool servers for this turn (the "ask another agent" tool). ACP agents get them on session/new and load. */
  mcpServers?: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
  /** The adapter registers how to add a message to the running turn (Codex turn/steer); null when it can't. */
  setSteer?(fn: ((text: string, images: Array<{ mime: string; abs: string }>) => Promise<boolean>) | null): void;
  /** CLI conversation id from an earlier turn, when the CLI supports resuming. */
  agentSessionId: string | null;
  agentPath: string;
  signal: AbortSignal;
  emit(type: string, data: unknown): void;
  /** Streams assistant text; the runner coalesces deltas before storing them. */
  text(delta: string): void;
  /** Resolves true only when the policy pre-authorises or the owner approves this exact action. */
  authorize(action: ActionRequest & { title: string; detail: string }): Promise<boolean>;
  setAgentSessionId(id: string): void;
  onProcess(p: ChildProcess): void;
  /** Build/test commands are recorded for Results. */
  recordRun(command: string, status: string, exitCode: number | null, output: string): void;
}

export interface TurnResult {
  status: 'completed' | 'failed' | 'cancelled';
  stopReason?: string;
  error?: string;
}

export interface Adapter {
  id: 'codex' | 'kiro' | 'antigravity' | 'cursor';
  name: string;
  run(ctx: TurnContext): Promise<TurnResult>;
}

export interface ModelInfo {
  id: string;
  name: string;
}

export const BUILD_CMD = /\b(flutter\s+(test|build|analyze)|npm\s+(run\s+)?(test|build|typecheck)|npx\s+(vitest|tsc)|vitest|tsc\b|go\s+(test|build|vet)|gradlew?|pytest|cargo\s+(test|build)|dart\s+(test|analyze))\b/;
