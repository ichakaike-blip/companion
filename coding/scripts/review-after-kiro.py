#!/usr/bin/env python3
"""One-off, durable follow-up for the owner's current gobent Kiro task."""
import hashlib
import os
from pathlib import Path
import subprocess
import time
import urllib.request


UNIT = 'companion-kiro-gobent-1796841014.service'
REPO = '/home/ubuntu/projects/gobent'
REPORT = Path('/home/ubuntu/setup-reports/build-artifacts/gobent-kiro-review-summary.txt')
LOG = Path('/home/ubuntu/projects/companion/.companion-uploads/gobent-review-job.log')
PROMPT = '''The owner explicitly requested this one-off follow-up after Kiro's current gobent task.
Kiro has stopped. Review its actual changes and test evidence, including any failure or incomplete work.
Read AGENTS.md and current Go handoff documents. Actual app entry: lib/main_go_phase4.dart.
Read /home/ubuntu/projects/companion/.companion-uploads/kiro-gobent-review.log and
docs/tasks/2026-12-09-go-app-reliability, then inspect the diff. The four authorized fixes are:
per-account/per-chat drafts; toggling off own message reactions; background feed refresh retaining
scroll and pagination; image paste in Go-backed ordinary chat and Spaces, including Android image
content insertion and explicit clipboard paste. Search is excluded.
Review actual Go API contracts, account isolation, async draft restore/send/dispose races, storage
serialization, no accidental post/reply draft exposure, scroll behavior, text-paste preservation,
image limits and upload error handling. Run meaningful regression tests and targeted analysis.
You may repair concrete defects or finish missing parts within these four authorized fixes.
Preserve all unrelated pre-existing dirty changes, including Wrapped, Spaces, profile and identity work.
No commit, push, deployment, live production data writes or secret disclosure. Do not claim tests pass
without running them. Update task artifacts and BENT_GO_REWRITE_CONTEXT.md with exact results.
Your final response is the owner's report: what is fixed, validation results, unresolved defects,
whether a Bent build is ready, and exact next steps. A completed agent process alone is not proof
that the fixes are correct. Do not confuse the Companion APK with a Bent APK.
'''


def notify(message, title='Bent: Kiro follow-up review finished'):
    topic = os.environ.get('CODING_NTFY_TOPIC', '')
    if not topic:
        print('Phone notification is not configured; report saved locally.', flush=True)
        return
    headers = {'Title': title}
    token = os.environ.get('CODING_NTFY_TOKEN')
    if token:
        headers['Authorization'] = 'Bearer ' + token
    base = os.environ.get('CODING_NOTIFY_BASE', '').rstrip('/')
    if base:
        artifact = 'a' + hashlib.sha256(str(REPORT).encode()).hexdigest()[:24]
        headers['Click'] = base + '/api/artifacts/' + artifact
    request = urllib.request.Request(
        os.environ.get('CODING_NTFY_URL', 'https://ntfy.sh').rstrip('/') + '/' + topic,
        data=message.encode(), headers=headers, method='POST')
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            print('Phone notification HTTP', response.status, flush=True)
    except Exception:
        print('Phone notification failed; report remains available locally.', flush=True)


def main():
    os.umask(0o077)
    print('Waiting for Kiro unit:', UNIT, flush=True)
    deadline = time.monotonic() + 6 * 3600
    while True:
        result = subprocess.run(['systemctl', '--user', 'show', UNIT,
                                 '--property=ActiveState', '--value'],
                                capture_output=True, text=True, timeout=15)
        if result.returncode:
            raise RuntimeError('Cannot inspect Kiro unit; refusing to start an overlapping reviewer')
        if result.stdout.strip() not in ('active', 'activating', 'reloading', 'deactivating'):
            break
        if time.monotonic() >= deadline:
            raise RuntimeError('Kiro still active after six hours; reviewer was not started')
        time.sleep(10)
    print('Kiro stopped; starting the authorized Bedrock Codex review.', flush=True)
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env['AWS_PROFILE'] = env.get('CODING_TEAM_AWS_PROFILE', 'companion-team-ec2')
    region = env.get('CODING_TEAM_BEDROCK_REGION', 'us-west-2')
    env['AWS_REGION'] = region
    args = ['codex', 'exec', '-C', REPO, '-m', 'global.openai.gpt-6.2-sol',
            '-c', 'model_provider="amazon-bedrock-runtime"',
            '-c', 'model_providers.amazon-bedrock-runtime.aws.region="' + region + '"',
            '-c', 'model_providers.amazon-bedrock-runtime.aws.profile="' + env['AWS_PROFILE'] + '"',
            '-c', 'model_providers.amazon-bedrock-runtime.aws.wire_api="responses"',
            '-c', 'service_tier="default"', '-c', 'web_search="disabled"',
            '-c', 'approval_policy="never"', '--sandbox', 'workspace-write',
            '--output-last-message', str(REPORT), '-']
    try:
        with LOG.open('a') as log:
            run = subprocess.run(args, input=PROMPT, text=True, env=env,
                                 stdout=log, stderr=log, timeout=3600)
        if run.returncode != 0:
            REPORT.write_text('Bent review did not complete successfully. Exit code: '
                              + str(run.returncode) + '. No verified-ready claim. See local job log.\n')
    except Exception as exc:
        REPORT.write_text('Bent review failed: ' + type(exc).__name__
                          + '. No verified-ready claim. See local job log.\n')
    if not REPORT.exists():
        REPORT.write_text('Reviewer produced no final report. Bent fixes are not verified ready.\n')
    print('Review result saved:', REPORT, flush=True)
    notify('Kiro has stopped and its follow-up review has finished. Open the saved report '
           'for fixes, test results and any remaining blockers. This does not mean an app was released.')


if __name__ == '__main__':
    main()
