#!/usr/bin/env bash
# IdleShells lab, the shells chats leave behind (architecture §3.17 "Idle shells"): the real stack
# inside scripts/lab/run <lab>: a lab herdr server, real omp on the chat lab's mock provider
# (../chattasks/mock.ts) and tf-hostd. chats.ts plays the app against it.
#
# Usage: scripts/lab/idleshells/chats.sh [--hostd BIN] [--fresh] <lab>
#   <lab>         idle-<name> (≤ 18 characters: herdr's socket path must fit sun_path); the herdr
#                 session is tf-lab-<lab>, the lab lives in /tmp/tf-lab-<lab>
#   --hostd BIN   the tf-hostd to run (default target/debug/tf-hostd); the lab runs its own copy
#   --fresh       stop the lab and delete /tmp/tf-lab-<lab> first
# Starts herdr, the mock (127.0.0.1:18771) and `tf-hostd daemon` (relay 47747); writes
# /tmp/tf-lab-<lab>/lab.env for chats.ts. Logs: /tmp/tf-lab-<lab>/logs, <hostd home>/hostd.log.
# Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="$repo/target/debug/tf-hostd"
fresh=0
usage() { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "chats: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 1 ] || { usage >&2; exit 64; }
lab="$1"
[[ "$lab" =~ ^idle-[a-z0-9-]+$ ]] || { echo "chats: lab names start with idle- ([a-z0-9-])" >&2; exit 64; }
[ "${#lab}" -le 18 ] || { echo "chats: lab name $lab is too long for herdr's socket path (18 characters at most)" >&2; exit 64; }
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "chats: no tf-hostd at $hostd" >&2; exit 66; }

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18771
relay=47747
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null; fi
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$mock_port" "$relay"; do
  port_busy "$p" && { echo "chats: 127.0.0.1:$p is taken; stop whatever holds it first" >&2; exit 69; }
done

"$run" "$lab" -- true # creates the lab's directories
home="$root/teleflock" agent="$root/omp-agent" logs="$root/logs"
mkdir -p "$home/ext" "$agent/extensions" "$logs" "$root/home/.omp/agent/extensions" "$root/home/src"
# Its own copy: a rebuild of the shared target mid-run must not swap the daemon.
cp "$hostd" "$root/tf-hostd"
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n  displayName: %s\n' "$relay" "$session" >"$home/omp-overlay.yml"
cp "$repo/host/teleflock-bridge/teleflock-bridge.ts" "$home/ext/"
cp "$here/../chattasks/models.yml" "$here/../chattasks/config.yml" "$agent/"

# Long-lived processes, detached from this shell (scripts/lab/run execs, so each pid is the process).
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
  echo "chats: $what did not come up within ${secs}s" >&2
  return 1
}

start herdr "$logs/herdr.log" herdr --session "$session" server
herdr_up() { "$run" "$lab" -- herdr --session "$session" status server 2>/dev/null | grep -q 'status: running'; }
wait_for "herdr server ($session)" 30 herdr_up
# herdr refuses to install its omp integration while PI_CODING_AGENT_DIR points Pi and omp at one
# dir (the lab's): install it into the lab home's ~/.omp/agent, then copy it into the lab's agent dir.
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "chats: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.log" bun "$here/../chattasks/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
# A debug build needs all of the 2 MiB a thread gets by default to continue an ended chat in a new
# tab (`agent.autoResumeNow`; a release build less than 256 KiB): twice that, so it can't overflow.
start hostd "$logs/hostd.stderr" env RUST_MIN_STACK=4194304 "TF_HOSTD_LOG=info,tf_hostd::ops::cleanup::shells=debug" "$root/tf-hostd" --relay-port "$relay" daemon
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"

cat >"$root/lab.env" <<EOF
LAB=$lab
ROOT=$root
SESSION=$session
RELAY_PORT=$relay
HOSTD=$root/tf-hostd
HOSTD_HOME=$home
LOGS=$logs
EOF
echo "lab $lab ready ($("$root/tf-hostd" --version))"
echo "drive:   scripts/lab/run $lab -- bun $here/chats.ts"
echo "stop:    scripts/lab/stop $lab --purge"
