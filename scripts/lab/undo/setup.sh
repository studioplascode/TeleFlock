#!/usr/bin/env bash
# Undo lab setup: the real stack for "Undo last message", inside scripts/lab/run <lab>: a lab herdr server,
# real omp with the working tree's TeleFlock bridge, tf-hostd, and a mock Anthropic provider that follows
# the script each prompt names and keeps every request it got (mock.ts).
#
# Usage: scripts/lab/undo/setup.sh [--hostd BIN] [--hostd-env K=V]… [--fresh] <lab> <relay-port> [bridge-file]
#   <lab>          undo-<name> (≤ 18 characters: herdr's socket path must fit sun_path); the herdr
#                  session is tf-lab-<lab>, the lab lives in /tmp/tf-lab-<lab>
#   <relay-port>   loopback port of the lab tf-hostd's collab relay
#   [bridge-file]  deployed as <TF_HOSTD_HOME>/ext/teleflock-bridge.ts (default: the working tree's
#                  host/teleflock-bridge/teleflock-bridge.ts)
#   --hostd BIN    the tf-hostd to run (default target/debug/tf-hostd); a copy in the lab runs
#   --hostd-env K=V  extra environment for the daemon (e.g. TF_HOSTD_LOG=info,tf_hostd::ops=debug); repeatable
#   --fresh        stop the lab and delete /tmp/tf-lab-<lab> first
#
# Prepares: TF_HOSTD_HOME (omp-overlay.yml: collab autoStart control on ws://127.0.0.1:<relay-port>;
# ext/teleflock-bridge.ts), the omp agent dir (models.yml, config.yml), a work dir.
# Starts: the lab's herdr server, the mock provider (127.0.0.1:18801) and `tf-hostd daemon`.
# Writes /tmp/tf-lab-<lab>/lab.env for drive.ts.
# Logs: /tmp/tf-lab-<lab>/logs (requests/<n>.json: what the model read). Stop with scripts/lab/stop <lab> [--purge].
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="$repo/target/debug/tf-hostd"
hostd_env=()
fresh=0
usage() { sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --hostd-env) hostd_env+=("$2"); shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] || { usage >&2; exit 64; }
lab="$1"
relay="$2"
bridge="$(readlink -f "${3:-$repo/host/teleflock-bridge/teleflock-bridge.ts}")"
[[ "$lab" =~ ^undo-[a-z0-9-]+$ ]] || { echo "setup: lab names start with undo- ([a-z0-9-])" >&2; exit 64; }
[ "${#lab}" -le 18 ] || { echo "setup: lab name $lab is too long for herdr's socket path (18 characters at most)" >&2; exit 64; }
[[ "$relay" =~ ^[0-9]+$ ]] || { echo "setup: bad relay port $relay" >&2; exit 64; }
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
for kv in "${hostd_env[@]}"; do [[ "$kv" =~ ^[A-Z_][A-Z0-9_]*= ]] || { echo "setup: bad --hostd-env $kv" >&2; exit 64; }; done
[ -f "$bridge" ] || { echo "setup: no bridge at $bridge" >&2; exit 66; }

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18801
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null; fi

port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
port_busy "$mock_port" && { echo "setup: 127.0.0.1:$mock_port is taken (another lab's mock?); stop that lab first" >&2; exit 69; }
port_busy "$relay" && { echo "setup: relay port $relay is taken" >&2; exit 69; }

"$run" "$lab" -- true # creates the lab's directories
home="$root/teleflock"
agent="$root/omp-agent"
work="$root/work"
logs="$root/logs"
mkdir -p "$home/ext" "$agent" "$logs/requests" "$work" "$root/bin"
cp "$hostd" "$root/bin/tf-hostd"
hostd="$root/bin/tf-hostd"

# TF_HOSTD_HOME: the collab overlay and the bridge every agent.start loads (`--config … -e …`).
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n  displayName: %s\n' "$relay" "$session" >"$home/omp-overlay.yml"
cp "$bridge" "$home/ext/teleflock-bridge.ts"
cp "$here/models.yml" "$here/config.yml" "$agent/"

printf '# Undo lab repo\n\nA folder for the agents under test.\n' >"$work/README.md"
TF_LAB_CWD="$work" "$run" "$lab" -- sh -c 'git init -q -b main && git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "lab repo"'

# Long-lived processes, detached from this shell; each one's pid is the process itself
# (scripts/lab/run execs).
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
# herdr refuses to install its omp integration while PI_CODING_AGENT_DIR points Pi and omp at one
# dir (the lab's): install it into the lab home's ~/.omp/agent, then copy it into the lab's agent dir.
mkdir -p "$root/home/.omp/agent/extensions" "$agent/extensions"
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi

start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.log" "MOCK_REQUESTS=$logs/requests" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
start hostd "$logs/hostd.stderr" env "${hostd_env[@]}" "$hostd" --relay-port "$relay" daemon
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"

cat >"$root/lab.env" <<EOF
LAB=$lab
ROOT=$root
SESSION=$session
RELAY_PORT=$relay
HOSTD=$hostd
HOSTD_HOME=$home
OMP_AGENT=$agent
WORK=$work
LOGS=$logs
BRIDGE=$bridge
MOCK_PORT=$mock_port
EOF

echo "lab $lab ready ($("$hostd" --version), bridge $(grep -m1 -o 'BRIDGE_VERSION = "[^"]*"' "$home/ext/teleflock-bridge.ts" || echo '?'))"
echo "logs:    $logs, $home/hostd.log"
echo "drive:   scripts/lab/run $lab -- bun $here/drive.ts --lab-env $root/lab.env"
echo "stop:    scripts/lab/stop $lab --purge"
