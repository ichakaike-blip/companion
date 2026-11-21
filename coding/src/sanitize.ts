/**
 * Redacts things that look like credentials before text is stored or sent to the phone.
 * Best effort: it catches common token shapes and KEY=value lines, not every secret.
 */
const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted aws key id]'],
  [/\bnvapi-[A-Za-z0-9_-]{20,}/g, '[redacted]'],
  [/\bsk-(proj-|ant-)?[A-Za-z0-9_-]{20,}/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, '[redacted]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted]'],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, '[redacted]'],
  [/\b1\/\/0[0-9A-Za-z_-]{30,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted jwt]'],
  [/(authorization\s*[:=]\s*(bearer|basic)\s+)[^\s"']+/gi, '$1[redacted]'],
  [/(\b(bearer)\s+)[A-Za-z0-9._~+/=-]{24,}/gi, '$1[redacted]'],
  [
    /(\b[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|CREDENTIALS?)[A-Z0-9_]*\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'\n]+)/g,
    '$1[redacted]',
  ],
  [/("(?:[a-z_]*(?:secret|token|password|api_key|apiKey|private_key|refresh_token|access_token|client_secret))"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Redacts every string inside a JSON-like value. */
export function redactDeep<T>(v: T, depth = 0): T {
  if (depth > 8) return v;
  if (typeof v === 'string') return redact(v) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1)) as unknown as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = redactDeep(x, depth + 1);
    return out as T;
  }
  return v;
}

/** Caps a string so one huge tool output can't bloat the database or the phone. */
export function clip(text: string, max = 20_000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [${text.length - max} more characters not shown]`;
}

/** Environment for agent and git child processes: no service secrets, just what CLIs need. */
export function childEnv(path: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'JAVA_HOME'];
  const env: NodeJS.ProcessEnv = { PATH: path, TERM: 'dumb', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return { ...env, ...extra };
}
