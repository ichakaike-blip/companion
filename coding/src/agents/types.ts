import type { ChildProcess } from 'node:child_process';
import type { PermissionMode } from '../db.js';
import type { ActionRequest } from './policy.js';

/** What an adapter gets for one job (one prompt turn). */
export interface TurnContext {
  sessionId: string;
  jobId: string;
  cwd: string;
  model: string;
  mode: PermissionMode;
  prompt: string;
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
  id: 'codex' | 'kiro' | 'antigravity';
  name: string;
  run(ctx: TurnContext): Promise<TurnResult>;
}

export interface ModelInfo {
  id: string;
  name: string;
}

export const BUILD_CMD = /\b(flutter\s+(test|build|analyze)|npm\s+(run\s+)?(test|build|typecheck)|npx\s+(vitest|tsc)|vitest|tsc\b|go\s+(test|build|vet)|gradlew?|pytest|cargo\s+(test|build)|dart\s+(test|analyze))\b/;
