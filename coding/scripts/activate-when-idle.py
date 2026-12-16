#!/usr/bin/env python3
"""Activate a built service once its jobs finish, then verify its chat capability.
Run in a separate user systemd unit so verification survives the coding service's restart.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import time
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--pid', required=True, type=int)
    parser.add_argument('--db', required=True)
    parser.add_argument('--log', required=True)
    parser.add_argument('--timeout', type=int, default=1800)
    parser.add_argument('--expected-team-aws-profile')
    args = parser.parse_args()
    os.umask(0o077)
    log_path = Path(args.log)

    def log(message):
        line = time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime()) + ' ' + message
        with log_path.open('a') as stream:
            stream.write(line + '\n')
        print(line, flush=True)

    def identity():
        proc = Path('/proc') / str(args.pid)
        command = (proc / 'cmdline').read_bytes().split(b'\0')
        if b'/home/ubuntu/projects/companion/coding/dist/main.js' not in command:
            raise RuntimeError('PID does not match Companion Coding; refusing to signal it')
        return (proc / 'stat').read_text().rsplit(')', 1)[1].split()[19]

    started = identity()
    log('Waiting for queued/running coding jobs to finish before activation.')
    idle = 0
    for _ in range(args.timeout):
        try:
            if identity() != started:
                raise RuntimeError('Service PID was reused; refusing to signal it')
        except FileNotFoundError:
            log('The original service exited independently; checking the replacement.')
            break
        with sqlite3.connect('file:' + args.db + '?mode=ro', uri=True, timeout=5) as db:
            count = db.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('running','queued')").fetchone()[0]
        idle = idle + 1 if count == 0 else 0
        if idle >= 3:
            if identity() != started:
                raise RuntimeError('Service identity changed before activation')
            log('Jobs finished. Requesting graceful service restart.')
            os.kill(args.pid, signal.SIGTERM)
            break
        time.sleep(1)
    else:
        raise RuntimeError('Timed out waiting for idle; service left running')

    for _ in range(120):
        try:
            pid = int(subprocess.check_output(['systemctl', 'show', 'companion-coding.service', '--property=MainPID', '--value'], text=True).strip())
            with urllib.request.urlopen('http://127.0.0.1:4517/health/features', timeout=2) as response:
                features = json.load(response)
            profile_matches = True
            if args.expected_team_aws_profile and pid:
                entries = (Path('/proc') / str(pid) / 'environ').read_bytes().split(b'\0')
                expected = ('CODING_TEAM_AWS_PROFILE=' + args.expected_team_aws_profile).encode()
                profile_matches = expected in entries
            if pid and pid != args.pid and profile_matches and features.get('teamChat') and features.get('teamChatVersion', 0) >= 1:
                log('PASS: replacement backend is running with Team chat enabled; PID=' + str(pid))
                if args.expected_team_aws_profile:
                    log('PASS: Team AWS credential profile=' + args.expected_team_aws_profile)
                return
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        time.sleep(0.5)
    raise RuntimeError('Replacement service did not verify its Team chat capability')


if __name__ == '__main__':
    main()
