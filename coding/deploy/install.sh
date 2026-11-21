#!/usr/bin/env bash
# Builds and (re)installs the companion-coding systemd service. Run as ubuntu (uses sudo for systemctl).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run build
sudo install -m 0644 deploy/companion-coding.service /etc/systemd/system/companion-coding.service
sudo systemctl daemon-reload
sudo systemctl enable companion-coding.service
sudo systemctl restart companion-coding.service
sleep 2
systemctl --no-pager --lines=5 status companion-coding.service
curl -fsS http://127.0.0.1:4517/health && echo
# Private HTTPS for the tailnet (requires Serve/HTTPS enabled for the tailnet once, in the admin console).
# Never use `tailscale funnel`.
tailscale serve --bg --https=443 http://127.0.0.1:4517 || echo "tailscale serve not enabled yet; see report"
