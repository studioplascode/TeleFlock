#!/usr/bin/env bash
# Collision radar lab (architecture §3.44): two real omp agents (a mock Anthropic Messages provider)
# edit one file in two worktrees of one repository, inside scripts/lab/run radar: a lab herdr server,
# the mock (127.0.0.1:18896), the lab's tf-hostd daemon (relay 47896, home /tmp/tf-lab-radar/teleflock).
#
# Usage: scripts/lab/radar/setup.sh [<tf-hostd>]   (default /tmp/tf-lab-radar/pinned/tf-hostd: copy a
#        built binary there first; the lab runs only its own copy)
# Then:  scripts/lab/run radar -- bun scripts/lab/radar/drive.ts       Stop: scripts/lab/stop radar --purge
#
# The repository <lab>/work/app (origin: a bare repository next to it) has src/app.ts (40 lines) and two
# linked worktrees, wt-a (branch radar-a) and wt-b (branch radar-b), forked from main.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
lab=radar
root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
relay=47896
mock_port=18896
hostd="$(readlink -f "${1:-$root/pinned/tf-hostd}")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$mock_port" "$relay"; do port_busy "$p" && { echo "setup: 127.0.0.1:$p is taken" >&2; exit 69; }; done

"$run" "$lab" -- true
home="$root/teleflock" agent="$root/omp-agent" work="$root/work" logs="$root/logs"
mkdir -p "$home/ext" "$agent/extensions" "$logs" "$work" "$root/home/.omp/agent/extensions"
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n' "$relay" >"$home/omp-overlay.yml"
cp "$repo/host/teleflock-bridge/teleflock-bridge.ts" "$home/ext/teleflock-bridge.ts"
cp "$here/models.yml" "$here/config.yml" "$agent/"
if [ ! -d "$work/app/.git" ]; then
  TF_LAB_CWD="$work" "$run" "$lab" -- sh -c '
    set -e
    git init -q --bare origin.git
    mkdir app && cd app && git init -q -b main
    mkdir src && i=1; while [ $i -le 40 ]; do echo "line $i" >>src/app.ts; i=$((i + 1)); done
    printf "lock 1\n" >Cargo.lock
    git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "radar lab"
    git remote add origin "$PWD/../origin.git" && git push -q origin main
    git fetch -q origin
    git worktree add -q -b radar-a ../wt-a origin/main && git worktree add -q -b radar-b ../wt-b origin/main'
fi

start() { # <name> <log> <command…>
  local name="$1" log="$2"
  shift 2
  setsid nohup "$run" "$lab" -- "$@" >"$log" 2>&1 </dev/null &
  echo $! >"$logs/$name.pid"
}
wait_for() { # <what> <seconds> <test…>
  local what="$1" secs="$2"
  shift 2
  for _ in $(seq 1 $((secs * 4))); do "$@" && return 0; sleep 0.25; done
  echo "setup: $what did not come up within ${secs}s" >&2
  return 1
}
start herdr "$logs/herdr.log" herdr --session "$session" server
herdr_up() { "$run" "$lab" -- herdr --session "$session" status server 2>/dev/null | grep -q 'status: running'; }
wait_for "herdr server ($session)" 30 herdr_up
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.jsonl" "MOCK_PORT=$mock_port" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
start hostd "$logs/hostd.stderr" "$hostd" --relay-port "$relay" daemon
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"
touch "$logs/mock.jsonl"
cat >"$root/lab.env" <<ENV
HERE=$here
SESSION=$session
RELAY_PORT=$relay
HOSTD=$hostd
HOSTD_HOME=$home
OMP_AGENT=$agent
WORK=$work
LOGS=$logs
MOCK_LOG=$logs/mock.jsonl
ENV
echo "lab $lab ready: $("$hostd" --version); omp $("$run" "$lab" -- omp --version 2>/dev/null | head -1)"
