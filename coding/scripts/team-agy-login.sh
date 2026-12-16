#!/usr/bin/env bash
# Run interactively as the service user. Select the new team's Google account in the browser.
set -euo pipefail
team_state="${CODING_STATE_DIR:-$HOME/.local/state/companion-coding}"
team_name="${CODING_TEAM_AGY_DIR_NAME:-antigravity-cli}"
team_gemini="${CODING_TEAM_AGY_GEMINI_DIR:-$team_state/team-gemini}"
umask 077
mkdir -p "$team_gemini/$team_name"
exec agy acp --app-data-dir "$team_name" --gemini-dir "$team_gemini" --login
