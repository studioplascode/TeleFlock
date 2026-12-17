#!/usr/bin/env bash
# Suggested replies lab (architecture §3.42): the secrets lab's setup (real omp with the working tree's
# bridge, a lab herdr server, a real tf-hostd, one loopback-only network namespace) with this folder's
# mock model (mock.ts) in place of the secrets mock, then drive.ts plays the app against that tf-hostd.
# Evidence: the driver's output (also in <lab>/logs/drive.log), <lab>/logs/replies-mock.log and mock-calls.jsonl
# (every model request: agent turns and sorting calls), the hostd log under <lab>/teleflock.
# Usage: scripts/lab/replies/run.sh [--hostd BIN] <lab>   (lab names are sec-<name>, ≤ 18 characters)
# Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd=()
if [ "${1:-}" = --hostd ]; then hostd=(--hostd "$2"); shift 2; fi
lab="${1:?lab name (sec-<name>)}"
"$repo/scripts/lab/secrets/setup.sh" "${hostd[@]}" --fresh "$lab"
# shellcheck disable=SC1090
. "/tmp/tf-lab-$lab/lab.env"
# The secrets mock goes: the process the setup started (setsid, nohup, run, nsenter and env exec in
# place, so its pid is bun's), only if its command line still names secrets/mock.ts.
pid="$(cat "$LOGS/mock.pid")"
if tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q "secrets/mock.ts"; then kill "$pid"; fi
for _ in $(seq 1 40); do nsenter --net="$NETNS" bash -c "exec 2>/dev/null 3<>/dev/tcp/127.0.0.1/$MOCK_PORT" || break; sleep 0.25; done
setsid nohup "$run" "$lab" -- nsenter --net="$NETNS" env "MOCK_PORT=$MOCK_PORT" "MOCK_LOG=$LOGS/replies-mock.log" "MOCK_CALLS=$LOGS/mock-calls.jsonl" bun "$here/mock.ts" >"$LOGS/mock.out" 2>&1 </dev/null &
echo $! >"$LOGS/mock.pid"
for _ in $(seq 1 80); do nsenter --net="$NETNS" bash -c "exec 2>/dev/null 3<>/dev/tcp/127.0.0.1/$MOCK_PORT" && break; sleep 0.25; done
grep -q "port=$MOCK_PORT" "$LOGS/replies-mock.log" || { echo "run: the replies mock did not come up (see $LOGS/mock.out)" >&2; exit 1; }
"$run" "$lab" -- nsenter --net="$NETNS" bun "$here/drive.ts" --lab-env "/tmp/tf-lab-$lab/lab.env" 2>&1 | tee "$LOGS/drive.log"
