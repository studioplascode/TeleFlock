#!/usr/bin/env bash
# Shell visualization lab, hostd half (bridge 2.8.0 `caps.shellViz`, docs/bridge-protocol.md
# "Script view"): real omp with the working tree's bridge, a lab herdr server, a real tf-hostd and
# the keyless mock Anthropic provider (mock.ts, models.yml, config.yml next to this file). Everything
# runs inside scripts/lab/run <lab> and in one network namespace with nothing but loopback.
# drive-hostd.ts then plays the TeleFlock app against that tf-hostd.
#
# Usage: scripts/lab/shellviz/setup-hostd.sh [--hostd BIN] [--fresh] <lab> <relay-port> [bridge-file]
#   <lab>          svl or svl-<name> (herdr session tf-lab-<lab>, lab dir /tmp/tf-lab-<lab>)
#   <relay-port>   loopback port of the lab tf-hostd's collab relay
#   [bridge-file]  deployed as <TF_HOSTD_HOME>/ext/teleflock-bridge.ts (default: the working tree's)
#   --hostd BIN    the tf-hostd to run (default target/ScriptViewLab/debug/tf-hostd)
#   --fresh        stop the lab and delete /tmp/tf-lab-<lab> first
# Writes /tmp/tf-lab-<lab>/lab.env for drive-hostd.ts. Stop with scripts/lab/stop <lab> [--purge].
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="$repo/target/ScriptViewLab/debug/tf-hostd"
fresh=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] || { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64; }
lab="$1"
relay="$2"
bridge="${3:-$repo/host/teleflock-bridge/teleflock-bridge.ts}"
[[ "$lab" =~ ^svl(-[a-z0-9-]+)?$ ]] || { echo "setup: lab names are svl or svl-<name>" >&2; exit 64; }
[[ "$relay" =~ ^[0-9]+$ ]] || { echo "setup: bad relay port $relay" >&2; exit 64; }
hostd="$(readlink -f "$hostd")"
bridge="$(readlink -f "$bridge")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
[ "$fresh" = 1 ] && "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18823
# What drive-hostd.ts restarts tf-hostd with, too: the script view's own debug lines ("bash scripts
# presented"), the bridge requests (`shellPresent` going to a connected bridge) and the feed's
# ("session file read": a resync's rows rebuilt from the file).
hostd_log="info,tf_hostd::shellviz=debug,tf_hostd::bridge=debug,tf_hostd::feed=debug"
"$run" "$lab" -- true # creates the lab's directories
home="$root/teleflock"
agent="$root/omp-agent"
work="$root/work"
logs="$root/logs"
mkdir -p "$home/ext" "$agent" "$logs" "$work"
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n  displayName: %s\n' "$relay" "$session" >"$home/omp-overlay.yml"
cp "$bridge" "$home/ext/teleflock-bridge.ts"
cp "$here/models.yml" "$here/config.yml" "$agent/"
printf '# Shell visualization lab repo\n' >"$work/README.md"
TF_LAB_CWD="$work" "$run" "$lab" -- sh -c 'git init -q -b main && git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "lab repo"'

# The network namespace every lab process runs in: loopback only.
setsid nohup "$run" "$lab" -- unshare -n sleep infinity >/dev/null 2>&1 </dev/null &
echo $! >"$logs/netns.pid"
# Its pid is the `sleep` once unshare made the namespace (setsid, run, env and unshare exec in place).
pid="$(cat "$logs/netns.pid")"
for _ in $(seq 1 100); do [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = sleep ] && [ "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/self/ns/net)" ] && break; sleep 0.1; done
[ "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/self/ns/net)" ] || { echo "setup: the lab's network namespace did not come up" >&2; exit 1; }
ns="/proc/$pid/ns/net"
nsenter --net="$ns" ip link set lo up
inns() { "$run" "$lab" -- nsenter --net="$ns" "$@"; }

start() { # <name> <log> <command…>
  local name="$1" log="$2"
  shift 2
  setsid nohup "$run" "$lab" -- nsenter --net="$ns" "$@" >"$log" 2>&1 </dev/null &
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
mkdir -p "$root/home/.omp/agent/extensions" "$agent/extensions"
if inns env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
fi
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.log" "MOCK_PORT=$mock_port" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 nsenter --net="$ns" bash -c "exec 3<>/dev/tcp/127.0.0.1/$mock_port"
start hostd "$logs/hostd.stderr" env "TF_HOSTD_LOG=$hostd_log" "$hostd" --relay-port "$relay" daemon
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"

cat >"$root/lab.env" <<ENV
LAB=$lab
ROOT=$root
REPO=$repo
SESSION=$session
RELAY_PORT=$relay
HOSTD=$hostd
HOSTD_LOG_FILTER=$hostd_log
HOSTD_HOME=$home
OMP_AGENT=$agent
OMP_HOME=$root/home
WORK=$work
LOGS=$logs
NETNS=$ns
MOCK_PORT=$mock_port
ENV
echo "lab $lab ready ($("$hostd" --version)); drive: scripts/lab/run $lab -- nsenter --net=$ns bun $here/drive-hostd.ts --lab-env $root/lab.env"
