# Companion Coding (VM-private service)

Runs Codex, Kiro and Antigravity on this VM for the owner's phone. It is reachable only over Tailscale and is
separate from the Cloud Run backend in `backend/`; it changes nothing there.

* Phone browser: **https://dev-workstation.tail2a63a8.ts.net/** (Tailscale Serve, tailnet only)
* Fallback: `http://100.89.29.98:4518/` (tailnet IP only, plain HTTP inside WireGuard; identity from `tailscale whois`)
* Flutter app: **Coding** tab, endpoint setting defaults to the Serve URL.

## Layout

| path | what |
| --- | --- |
| `src/main.ts` | wiring, listeners, shutdown |
| `src/server.ts` | HTTP API (contract: `~/coding-api-contract.txt`), SSE, static files from `public/` |
| `src/auth.ts` | Tailscale identity, owner check, cookie sessions, CSRF |
| `src/jobs.ts` | queue (max 2), per-checkout edit lock, emulator flock, approvals, cancel, restart reconciliation |
| `src/agents/acp.ts` | Kiro (`kiro-cli acp --agent-engine v2`) and Antigravity (`agy acp`) over ACP |
| `src/agents/codex.ts` | Codex over `codex app-server` |
| `src/agents/policy.ts` | server-side permission policy |
| `src/terminal.ts` | approved-command console, per-session persistent log |
| `src/results.ts` | Results view and the artifact allowlist |
| `public/` | mobile web client (vanilla JS) |
| `tests/` | vitest: API, auth/CSRF, traversal, approvals, SSE resume, cancel, restart (fake CLIs in `tests/fixtures`) |

State lives outside the repo in `~/.local/state/companion-coding/` (0700): `coding.db` (SQLite, WAL), `worktrees/`, `terminal/`.

## Security model

* **Listeners:** `127.0.0.1:4517` for Serve, plus optionally `100.89.29.98:4518`. It never binds a public address and never uses Funnel.
* **Identity on loopback:** `Tailscale-User-Login` is trusted only when the client end of the TCP connection belongs to uid 0
  (tailscaled), checked in `/proc/net/tcp`. A process running as `ubuntu` that forges the headers gets 401. The unit sets
  `NoNewPrivileges`, so agents can't sudo to root.
* **Identity on the tailnet listener:** `tailscale whois <peer-ip>`. Headers are ignored, tagged nodes are refused, and so is
  the VM's own tailnet IP.
* **Owner only:** the login must equal the node owner from `tailscale status` (`ichaka@bent.com.ng`).
* **Session cookie:** `GET /api/bootstrap` sets `__Host-cc` (HttpOnly, SameSite=Strict, Secure; `cc` without Secure on the
  HTTP fallback). The cookie is stored hashed in SQLite and lasts 14 days.
* **Mutations need:** the cookie, `X-CSRF-Token`, an allowlisted `Origin` when one is sent, and no `Sec-Fetch-Site: cross-site`.
  There are no CORS headers, and the CSP is strict.
* **Approvals:** agents never get skip-permission or trust flags. Every tool permission request goes through `policy.ts`:
  * Reads inside the checkout run without asking.
  * Edits inside the checkout run without asking only in "edits" mode.
  * In "Ask" and "Allow edits" modes, commands, deletes, network access, anything outside the checkout, and `.env`/keys/`.git` ask the owner.
    git push, deploys, rm -rf and sudo are flagged high risk.
  * An approval is bound to its session and job, can be decided once, and the agent is always answered `allow_once`/`accept`,
    never the agent's own "always" (its scope, e.g. a whole tool, is broader than what the owner approved).
  * An approval expires on cancel, after 30 minutes, or on restart.
* **Remembered approvals** (`src/grants.ts`): a card offers **Approve once**, **Always approve for this session** and **Deny**.
  "Always" stores a grant in SQLite (`grants`, survives restarts) for the owner, session, project, checkout and one exact
  signature, and the server answers later matching requests itself (audited in `grant_audit`, labels only):
  * agent command: the exact command text (outer whitespace trimmed, nothing else normalised) plus any attached directory;
  * agent file edit: each canonical file path (realpath of the nearest existing ancestor; `..`, symlinked targets and
    paths outside the checkout are refused);
  * terminal console command: the exact text in the session folder (separate from agent commands).
  * Never rememberable: anything the policy marks high risk (deletes, moves, git push/reset, deploy CLIs, sudo, rm -rf,
    credential files, `.git`), network fetches, reads outside the project, commands that reach other hosts (curl, wget,
    ssh, git fetch/pull/clone ...) or mention credentials. Those offer Approve once and Deny only; the API refuses "always".
  * "Always" also answers other actions in the same session already waiting on a covered scope.
  * Revoke from Approvals (web) or the Permissions sheet (app); the next matching action asks again.
* **Modes:** "Ask" asks for every edit and command. "Allow edits" only pre-approves file edits inside the checkout;
  commands still ask. "Approve for me" (`auto`) is full trust: every action runs without asking, including high-risk
  ones, so agents can work unattended; the policy's risk label is kept in the verdict. Modes and remembered approvals
  are independent.
* **Codex sandbox:** read-only in ask mode and workspace-write in edits mode, with approval policy `untrusted`.
* **No shell for prompts:** prompts go inside JSON-RPC bodies on stdin, and every subprocess uses argv. The terminal console
  runs `bash -c` only after the owner approves that exact command.
* **Artifacts:** only png/jpg/webp/apk and `*summary*.txt` under `~/setup-reports/build-artifacts` (no raw-log folders,
  no symlinks, name blocklist), plus report `.txt` files, which are redacted before sending.

## Operate

```sh
sudo systemctl status companion-coding        # health
journalctl -u companion-coding -f              # logs (no prompts or secrets are logged)
sudo systemctl restart companion-coding        # running jobs become "interrupted"; history is kept
curl -s http://127.0.0.1:4517/health
sudo tailscale serve status                    # must show "(tailnet only)"; never run `tailscale funnel`
coding/deploy/install.sh                       # build, test, (re)install unit, enable Serve
```

Backup: `sqlite3 ~/.local/state/companion-coding/coding.db ".backup '$HOME/coding-backup-$(date +%F).db'"`.
Remove an agent worktree only when it is clean: `git -C ~/projects/<p> worktree remove <path>`. A worktree with
uncommitted changes is refused, so owner work is never discarded.

## Develop

```sh
npm ci && npm run typecheck && npm test && npm run build
```
