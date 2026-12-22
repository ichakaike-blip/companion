# Companion Coding (VM-private service)

Runs Codex, Kiro, Cursor and Antigravity on this VM for the owner's phone. It is reachable only over Tailscale and is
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
| `src/jobs.ts` | queue (six Team slots and four individual slots by default), per-checkout edit lock, emulator flock, approvals, cancel, restart reconciliation |
| `src/agents/acp.ts` | Cursor (`cursor-agent acp --trust`), Kiro (`kiro-cli acp --agent-engine v2`) and Antigravity (`agy acp`) over ACP |
| `src/agents/codex.ts` | Codex over `codex app-server` |
| `src/agents/policy.ts` | server-side permission policy |
| `src/terminal.ts` | approved-command console, per-session persistent log |
| `src/results.ts` | Results view and the artifact allowlist |
| `src/notify.ts` | ntfy phone notifications: approval buttons, run finished |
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

## Phone notifications (ntfy)

Two kinds, sent to an [ntfy](https://ntfy.sh) topic and shown by the ntfy Android app:

* **Needs approval:** every approval request, at any risk level, with **Approve** and **Deny** buttons. The ntfy app
  runs a button's HTTP request in the background, so you decide from the notification shade or lock screen without
  opening any app. High-risk actions (git push, rm -rf, sudo ...) arrive at urgent priority with a "High risk" title.
  The buttons are "approve once" and "deny"; they never create an "Always approve" grant.
* **Run finished:** completed, failed, stopped and interrupted (including after a restart). Steering a running turn,
  cancelling a job that never started, and the helper turns of "ask another agent" do not send one.

An approval answered in the app, expired, or cancelled clears its notification.

**How the buttons stay safe.** Each button calls `POST <base>/api/notify/approvals/<id>/<approve|deny>` and must pass:
the request comes through Tailscale from the owner (same check as every other API call), it carries the one-time
`X-Notify-Token` minted for that approval (only its SHA-256 is stored; burned on first use, valid for that approval
only), there is no `Origin`/cross-site header, and the approval is still pending. So the phone needs Tailscale
connected for the buttons to work; off the tailnet the tap fails and the notification stays. Anyone who reads the
topic sees the approval text and token but cannot use it without being the owner on the tailnet.

**Setup**

1. Put the settings in `~/.config/companion-coding/env` (mode 0600, read by the systemd unit):

   ```sh
   CODING_NTFY_TOPIC=<16-64 chars of A-Z a-z 0-9 _ ->     # the secret; on ntfy.sh anyone who knows it can read it
   # CODING_NTFY_URL=https://ntfy.sh                        # default; or your own ntfy server on the tailnet
   # CODING_NTFY_TOKEN=tk_...                               # only for a server with access control
   # CODING_NOTIFY_BASE=https://dev-workstation.tail2a63a8.ts.net   # default: https://<first CODING_PUBLIC_HOSTS>
   ```
2. `sudo systemctl restart companion-coding` (running jobs become "interrupted").
3. In the ntfy Android app, subscribe to the same topic. Allow notifications and turn off battery optimisation for it.
4. Keep Tailscale connected on the phone.

On the public ntfy.sh server the approval text (command or file path, redacted) passes through ntfy's servers. To keep
it on your own machines, run ntfy on the VM, set `CODING_NTFY_URL` to its tailnet address and subscribe the app to that
server. Without a topic, notifications are off.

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

## Team workspace

Team jobs use CODING_MAX_JOBS slots (default six). Individual sessions have four additional slots. A Team retains exclusive access to its checkout until the run stops. A separate worktree can run concurrently.

The Team composer keeps usage, permissions, round count and activity within reach. Select
the permission and round indicator to change an existing chat. **Apply to this chat** saves
the changes. Permissions affect the next agent action. Full trust can also release pending
requests. Model choices take effect when the next job for that role starts. Project and
checkout stay fixed because moving them would separate the chat from its files.

A round is one implementation attempt and the resulting review. The team stops early
when review passes. **Resume** lets a stopped team continue in place, even at the limit.
**Ask Codex** requests a review of the current checkout in an idle chat. It uses Bedrock
and instructs Codex to report findings without editing. The service checks for unexpected
checkout changes. Review-only findings are returned to the owner without an automatic fix
loop. AGY can also request review through the companion tool, which schedules it for the
end of the turn. Codex publishes its report directly in chat.

The app's **Coding → Team** screen and web **Team workspace** (`/team.html`) run a separate workflow:
AGY coordinates and implements UI using the project's installed UI skills; AGY can assign independent work to up to five Kiro workers concurrently or one Cursor worker.
Workers inherit the selected model and share a checkout. AGY must assign disjoint files and wait before writing.
The service starts a fresh Codex review after implementation. Codex groups findings into repair tasks.
The service sends these directly to the selected executor and waits for every repair before fresh review.
Duplicate declared file paths or missing task structure trigger a single combined repair assignment.
The round limit includes initial implementation. Resume continues a stopped repair loop without restarting AGY.
A pass without an unambiguous final review verdict stops for attention. Review checks fingerprint
tracked, staged and untracked changes so a reviewer cannot edit and immediately self-certify a pass.
These checks do not prove correctness; transcripts, test results and diffs remain available for review.

Team runs, stages and member sessions are durable SQLite records. A service restart interrupts running
work; use **Resume** explicitly after inspecting it. Queued jobs survive. **Stop team** cancels all its
queued/running members. Resume grants one additional pass when the previous limit was exhausted.
The worker-task limit is 12 per implementation pass; children cannot delegate. At least two job slots
are required, and a worker slot is reserved while coordinators wait to prevent delegation deadlocks.

Team runs default to a separate worktree starting at committed HEAD, so uncommitted changes in the
original checkout are not included. Turn that option off to work in the project checkout. Unrelated
agent jobs cannot start in a checkout held by an active team. Team member sessions are inspectable
through existing session APIs, but separate prompts, permission changes and terminal commands are
refused; use the Team controls. Normal permissions still apply to every agent action. **Allow edits**
pre-approves file edits but commands ask; **Approve for me** is the existing full-trust mode.

### Accounts and Bedrock

Individual Kiro, Cursor and Antigravity sessions retain their current CLI accounts. Individual Codex uses the same Amazon Bedrock provider, region, credentials and model list as Team Codex, including the default service tier and disabled web search. Team AGY uses separate `--app-data-dir`
and `--gemini-dir` locations under the service state directory. The app-data argument is a relative
subdirectory name within the isolated Gemini directory, as required by the AGY language server. Kiro keeps the existing account.
Codex explicitly selects `amazon-bedrock-runtime` and forwards only the AWS authentication variables
needed for that process; it does not silently fall back to ChatGPT. Supported models are discovered
from the configured provider. Model discovery alone does not prove AWS model invocation permission. Start a new individual Codex session to pick a Bedrock model; an older session keeps the model id it was created with.

1. Run `coding/scripts/team-agy-login.sh` interactively as the service user and sign into the **new**
   Google account in the browser. The script does not copy the existing AGY credentials.
2. Set the AWS credentials/profile and region in the service environment; see
   `deploy/team.env.example`. The AWS identity must be entitled to a supported OpenAI model in that region.
   This repository's existing backend Bedrock IAM policy is not automatically expanded. Runtime uses
   `us.`/`global.` inference profile IDs. Set `CODING_TEAM_BEDROCK_PROVIDER=amazon-bedrock` only
   when deliberately selecting Mantle, its region, and matching model IDs instead.
3. Rebuild the service (`npm run typecheck && npm test && npm run build`) and restart it when existing
   jobs can be interrupted. Build/install the updated Flutter app for the native Team screen.
4. Open Team, refresh accounts, choose each model explicitly, and start a small smoke task. AGY model
   discovery uses the isolated ACP profile, rather than the individual account's `agy models` output.

Authentication and live inference must be checked with the actual accounts. No real-provider task is
run by automated tests. Bedrock availability does not imply hosted Codex web/review/security agents are available;
the reviewer is a local Codex session and reports missing research tools. This release bounds passes
and worker tasks, but does not enforce a dollar budget or estimate token savings.

Use `POST /api/teams/:id/settings` with any of `mode`, `max_passes`, `agy_model`,
`executor`, `kiro_model`, `cursor_model` and `codex_model`. Use `POST /api/teams/:id/review` to ask Codex directly.

API: `GET /api/teams/config`, `GET/POST /api/teams`, `GET /api/teams/:id`,
`POST /api/teams/:id/cancel`, `POST /api/teams/:id/resume`. Mutations use the same owner, session-cookie
and CSRF checks as individual sessions. `teams.ts` owns orchestration; `team-profile.ts` owns accounts.

### Unattended EC2 Bedrock credentials

The deployed VM uses the `CompanionTeamBedrock` EC2 role and the
`companion-team-ec2` AWS profile. Its policy permits OpenAI GPT inference and
model discovery, without IAM or EC2 administration. The checked-in policy and
trust documents are `deploy/team-bedrock-role-policy.json` and
`deploy/team-bedrock-role-trust.json`; they describe this account's deployment.

Codex on this VM rejected direct instance-metadata credential lookup. Its
standard process credential provider works with this `~/.aws/config` setup:

```ini
[profile companion-team-ec2-source]
region = us-west-2

[profile companion-team-ec2]
region = us-west-2
credential_process = /home/ubuntu/.local/bin/aws configure export-credentials --profile companion-team-ec2-source --format process
```

The source profile has no login session or static keys. AWS CLI obtains rotating
credentials from the attached EC2 role; its process output includes Expiration,
so Codex refreshes by rerunning the helper. Never log that output: it contains
temporary credentials. Set `CODING_TEAM_AWS_PROFILE=companion-team-ec2` in the
service environment. The separate `companion-team` browser-login profile remains
for manual AWS administration and is not used by Team GPT.

Deployment verification on 10 December 2026: STS returned the expected assumed
role; a live Codex adapter call to `global.openai.gpt-6.2-sol` returned
`ROLE_BEDROCK_OK`; the helper reported expiring credentials. A service restart
is needed after changing its selected profile. The idle activation helper can
verify it with `--expected-team-aws-profile companion-team-ec2`.

### Chat with AGY and paste images

Team now opens as a conversation with AGY. Project selection is visible; model, permission and review
settings are behind Settings. Start with text or an image, continue in the same conversation, and send
another message while AGY, a Kiro worker, or Codex is working to steer. Obsolete worker/reviewer jobs
stop before the latest instruction proceeds. AGY's native conversation is reused across turns; normal
follow-ups send the new instruction with short routing guidance and relevant prior review findings.
During active work, use **View status** on the web or type `update?` in Team. A bare progress
check reads job, activity and approval state without steering agents, consuming a pass, or calling
a model. A message with attachments or a new instruction still goes through normal steering.
Web transcripts keep Close and Latest in the header. Both workspaces render Markdown tables
with horizontal scrolling for wide content. In individual web sessions, **Tools** opens
approvals, changes, terminal and results. Switching sessions preserves drafts in memory.
Conversational answers and clarification pauses do not launch Codex. Completed implementation turns
still receive automatic review, with activity, approvals and details available below the conversation.

Both web chat composers accept pasted clipboard images. Team also has an attachment picker, previews
and image-only messages. Android's regular and Team composers support Photos, Camera, a **Paste image**
action and rich image insertion from compatible keyboards (such as a keyboard clipboard's image tile).
Normal text paste is preserved. Clipboard access occurs on an explicit paste action; it does not monitor
the clipboard. Android image paste uses content URIs granted by the clipboard/keyboard; unsupported
clipboard formats can still be attached from Photos. Six attachments, 10 MB per file and 20 MB total
are enforced. Photos, PDFs, text, MP3 and MP4 files can be attached. Chat images are saved in the project's ignored upload directory and served only to the
owner through a registered Team image URL; arbitrary filesystem paths are refused. MP3 and MP4 files
are saved the same way and listed by name for the agent.

Chat API additions: `GET /api/teams/:id/chat`, `POST /api/teams/:id/messages` with optional
`attachments`, and `GET /api/teams/:id/image?path=...`. Set `chat:true` when creating a conversation;
the earlier bounded-run API remains compatible. Browser checks: `node tests/team-browser.mjs`
(requires Google Chrome), covering image paste, previews, send, steering and ordinary text paste.

### Team usage and checkout coordination

Team's usage panel is available on web and Android via `GET /api/teams/usage`.
It reads AGY quota from the isolated Team Google account, Kiro credits from the existing
Kiro account, and Cursor included usage from the signed-in Cursor CLI account. Quota is
cached for two minutes and supports explicit refresh. Known exhausted free-tier AGY quota
produces a visible error with its reset time before a new task starts. Quota lookup does
not submit an inference prompt. The individual workspace shows the same Cursor meter.

GPT costs are estimates from Bedrock token events, including cache reads/writes and
long-context rates. They show today, month, and selected conversation totals in USD on
both the Team workspace and the individual workspace, including the phone app. Team
conversations and individual Codex sessions on this Bedrock setup are included. Historical
Team token events are recovered from local Codex rollouts and cumulative events deduplicated.
Unreported tokens and models without configured prices are marked incomplete. Prices use
published Standard commercial rates, exclude taxes, discounts, and tool charges, and are
not an AWS invoice. Team Bedrock sessions explicitly request the default service tier.
The [AWS GPT-6.3 Astra rate card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html)
covers global and geographic inference and the 272,000 input token threshold. Startup prices
previously unpriced Astra samples without duplicating usage or changing counters.

The selected conversation displays its actual project and checkout path. While another
session holds the same checkout, AGY stays queued and the chat reports that wait. While Kiro holds
the checkout, AGY waits before mutating it rather than receiving a permission rejection;
plain `git status` remains available. Live activity and message receipts remain visible while
waiting for an assistant reply. Account limits, model transport failures, and queued checkout
access must not be presented as a completed assistant reply.

### Activating a build from an active coding conversation

The service must finish its own conversation before restarting. Use `scripts/activate-when-idle.py`
from a separate **user systemd unit**, with the current service PID and the durable state database/log
paths. The script lives in the project, not `/tmp`: this service uses `PrivateTmp`, whose contents can
change on restart. A separate unit survives the coding service's control-group shutdown, waits for a
replacement PID, then verifies `/health/features` advertises `teamChat:true` and `teamChatVersion:1`.
Its durable log is `~/.local/state/companion-coding/team-activation.log`. The Team web client checks
that capability and reconnects automatically while a backend update is pending, instead of displaying
a generic missing-route error.

### VM build storage

The 200 GiB volume (UUID `22d17fca-b41e-4f3b-bbd3-9ec3231e5d71`) mounts at
`/mnt/build-data` through `/etc/fstab`. Build storage was moved with verified
rsync copies and the original paths retained as symlinks:

- `/home/ubuntu/projects/gobent/build` → `/mnt/build-data/gobent/build`
- `/home/ubuntu/projects/gobent/.work/gocache` → `/mnt/build-data/gobent/go-cache`
- `/home/ubuntu/projects/gobent/.work/go-reliability/gocache` → `/mnt/build-data/gobent/reliability-go-cache`
- `/home/ubuntu/projects/companion/app/build` → `/mnt/build-data/companion/build`

Check `findmnt /mnt/build-data` before builds. If a clean command removes a
build symlink, recreate that link while the source path is absent rather than
creating a new build directory on the root disk. Source checkouts, signing
files, published artifacts, global Gradle caches and active services were not
relocated. The move left about 11 GiB free on root and 191 GiB on the new volume
before the next Companion release build.

Team chat includes a jump-to-latest arrow on web and Android. It appears when the reader is away from the end, preserves their scroll position while replies arrive, and hides at the end. Browser and native widget regressions cover this behavior. Android settles variable-height row extents when jumping and cancels follow-to-end when the member scrolls manually.

### Voice prompts in individual sessions

Set these variables in the coding service environment (the supplied unit reads
`~/.config/companion-coding/env`) and rebuild and restart the service.

```dotenv
VOICE_REGION=us-east-1
VOICE_ENABLED=true
```

Use server-side AWS credentials with transcribe:StartStreamTranscription.
Audio streams through the authenticated coding service to Amazon Transcribe.
Transcription is billable while recording, including silence.

Tap the microphone in an individual session or the Team workspace and tap Stop when finished.
A new Team chat can be dictated before it is created. On the web, Alt+M toggles recording. Pauses do not end dictation.
Stop inserts the US English transcript into the composer without rewriting it.
Send is separate. Cancel discards the recording. One recording can run at a
time for up to 30 minutes. Audio stays in memory on the coding server.


### Cursor and executor selection

Individual sessions offer Kiro, Codex and Cursor. Codex uses the Team Bedrock setup. Existing Antigravity sessions
keep their history. In Team chat settings, choose Kiro or Cursor as the executor
and select its model. Switch between turns to keep the same checkout and lead
conversation. Existing runs default to Kiro. Team creation requires only the
selected executor’s model, plus the AGY and Codex models.

Install Cursor CLI under the service user and run `cursor-agent login`.
Companion reads the available models and default through ACP. Cursor CLI
trusts the chosen checkout, so use trusted projects. Ask uses Cursor's native
read-only mode. In agent mode Cursor can write files directly. Companion
handles permission requests that Cursor emits. Change modes between turns.
