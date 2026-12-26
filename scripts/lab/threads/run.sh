#!/usr/bin/env bash
# Subagents on omp's worker threads (bridge 2.13.0, docs/bridge-protocol.md "Subagents on worker threads"): the F5
# lab's setup (real omp with the working tree's bridge, a lab herdr server, a real tf-hostd) with this folder's
# settings and mock model in place of the F5 lab's, and an extension (probe.ts) that says which thread each
# subagent runs on; then drive.ts plays the app against that tf-hostd.
# Evidence: the driver's output (also in <lab>/logs/drive.log), <lab>/logs/threads.log (the threads),
# threads-mock.log and mock-seen.jsonl (every tool and subagent result the model saw), <lab>/teleflock/hostd.log.
# Usage: scripts/lab/threads/run.sh [--hostd BIN] [--omp BIN] [--bridge FILE] <lab> [relay-port]
#   <lab>          f5-<name>, ≤ 18 characters; an old one of that name is purged first
#   [relay-port]   default 47791
#   --hostd BIN    default target/debug/tf-hostd; --omp BIN: default ~/.local/bin/omp. The lab runs copies of both.
#   --bridge FILE  default host/teleflock-bridge/teleflock-bridge.ts
# Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="$repo/target/debug/tf-hostd"
omp="${HOME:-/root}/.local/bin/omp"
bridge="$repo/host/teleflock-bridge/teleflock-bridge.ts"
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --omp) omp="$2"; shift 2 ;;
    --bridge) bridge="$2"; shift 2 ;;
    *) break ;;
  esac
done
lab="${1:?lab name (f5-<name>)}"
relay="${2:-47791}"
root="/tmp/tf-lab-$lab"
"$repo/scripts/lab/stop" "$lab" --purge >/dev/null

# The lab's login shells (tf-hostd reads PATH from one) and herdr's panes find its omp first.
mkdir -p "$root/bin" "$root/pinned" "$root/home"
cp "$(readlink -f "$omp")" "$root/bin/omp"
cp "$(readlink -f "$hostd")" "$root/pinned/tf-hostd"
lab_path="$("$run" "$lab" --print-env | sed -n 's/^PATH=//p')"
for rc in .profile .bashrc; do printf 'export PATH="%s:%s"\n' "$root/bin" "$lab_path" >"$root/home/$rc"; done
"$repo/scripts/lab/f5/setup.sh" --hostd "$root/pinned/tf-hostd" "$lab" "$relay" "$bridge"
# shellcheck disable=SC1090
. "$root/lab.env"
cp "$here/config.yml" "$OMP_AGENT/config.yml"
sed "s|@LOG@|$LOGS/threads.log|" "$here/probe.ts" >"$OMP_AGENT/extensions/threads-probe.ts"

# The F5 mock goes: the process the setup started, only if its command line still names f5/mock.ts.
if tr '\0' ' ' <"/proc/$MOCK_PID/cmdline" 2>/dev/null | grep -q "f5/mock.ts"; then kill "$MOCK_PID"; fi
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$MOCK_PORT") 2>/dev/null; }
for _ in $(seq 1 40); do port_busy || break; sleep 0.25; done
setsid nohup "$run" "$lab" -- env "MOCK_PORT=$MOCK_PORT" "MOCK_LOG=$LOGS/threads-mock.log" "MOCK_SEEN=$LOGS/mock-seen.jsonl" bun "$here/mock.ts" >"$LOGS/mock.out" 2>&1 </dev/null &
echo $! >"$LOGS/mock.pid"
for _ in $(seq 1 80); do port_busy && break; sleep 0.25; done
grep -q "port=$MOCK_PORT" "$LOGS/threads-mock.log" || { echo "run: the threads mock did not come up (see $LOGS/mock.out)" >&2; exit 1; }
"$run" "$lab" -- bun "$here/drive.ts" --lab-env "$root/lab.env" 2>&1 | tee "$LOGS/drive.log"
