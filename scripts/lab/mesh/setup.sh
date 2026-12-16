#!/usr/bin/env bash
# Agent mesh lab (architecture §3.34, docs/bridge-protocol.md "Agent mesh (`caps.mesh`)"): omp's
# agent mesh between real omp instances, the TeleFlock agents a real tf-hostd starts in a lab herdr
# server, each with the working tree's bridge, and the keyless mock Anthropic provider (mock.ts,
# models.yml, config.yml next to this file) that scripts their messages to each other. Everything
# runs inside scripts/lab/run <lab> and in one network namespace with nothing but loopback; omp's
# own daemon (the `agents` room every instance joins) is the lab's too: omp keeps it under
# $HOME/.omp/run/daemon (or $XDG_STATE_HOME/omp/run/daemon), and the lab's HOME and XDG dirs are its
# own. drive.ts then plays the TeleFlock app against that tf-hostd.
#
# Usage: scripts/lab/mesh/setup.sh [--hostd BIN] [--omp BIN] [--fresh] <lab> [bridge-file]
#   <lab>          mesh or mesh-<name> (≤ 18 characters: herdr's socket path must fit sun_path)
#   [bridge-file]  deployed as <TF_HOSTD_HOME>/ext/teleflock-bridge.ts (default: the working tree's)
#   --hostd BIN    the tf-hostd to run (default target/MeshLab/debug/tf-hostd)
#   --omp BIN      the omp copied into the lab (default ~/.local/bin/omp); the lab's login shells and
#                  herdr panes find it first on PATH, so its agents (and the omp daemon the first of
#                  them starts) run exactly this build
#   --fresh        stop the lab and delete /tmp/tf-lab-<lab> first
# Work folders (git repos), one per agent: <lab>/work/api (alpha), <lab>/work/web (bravo) and
# <lab>/work/offline (charlie), whose project settings (.omp/config.yml) turn omp's
# `task.crossInstance` off. Writes /tmp/tf-lab-<lab>/lab.env for drive.ts. Logs:
# /tmp/tf-lab-<lab>/logs (mock.log; hostd.stderr; hostd: teleflock/hostd.log).
# Stop with scripts/lab/stop <lab> [--purge] (it stops omp's lab daemon too: TF_LAB is in its
# environment).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="$repo/target/MeshLab/debug/tf-hostd"
omp="${HOME:-/root}/.local/bin/omp"
fresh=0
usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --omp) omp="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 1 ] || { usage >&2; exit 64; }
lab="$1"
bridge="${2:-$repo/host/teleflock-bridge/teleflock-bridge.ts}"
[[ "$lab" =~ ^mesh(-[a-z0-9-]+)?$ ]] || { echo "setup: lab names are mesh or mesh-<name>" >&2; exit 64; }
[ "${#lab}" -le 18 ] || { echo "setup: lab name $lab is too long for herdr's socket path (18 characters at most)" >&2; exit 64; }
hostd="$(readlink -f "$hostd")"
omp="$(readlink -f "$omp")"
bridge="$(readlink -f "$bridge")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
[ -x "$omp" ] || { echo "setup: no omp at $omp" >&2; exit 66; }
[ -f "$bridge" ] || { echo "setup: no bridge at $bridge" >&2; exit 66; }
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true; fi

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18809
relay=47809
# The mesh's own lines (`mesh` reports, the view's publishing), the bridges' and the agent chat logs'.
hostd_log="info,tf_hostd::mesh=debug,tf_hostd::agent_chat=debug,tf_hostd::bridge=debug"
"$run" "$lab" -- true # creates the lab's directories
home="$root/teleflock"
agent="$root/omp-agent"
logs="$root/logs"
mkdir -p "$home/ext" "$agent" "$logs" "$root/bin" "$root/pinned"

# Pinned copies: a rebuild or an omp update mid-run must not swap the binaries under the lab. The omp
# copy comes first on the PATH of the lab's login shells (tf-hostd reads PATH from one) and of
# herdr's panes.
pin() { cp "$1" "$2.tmp" && mv "$2.tmp" "$2"; }
pin "$omp" "$root/bin/omp"
pin "$hostd" "$root/pinned/tf-hostd"
omp="$root/bin/omp" hostd="$root/pinned/tf-hostd"
lab_path="$("$run" "$lab" --print-env | sed -n 's/^PATH=//p')"
for rc in .profile .bashrc; do printf 'export PATH="%s:%s"\n' "$root/bin" "$lab_path" >"$root/home/$rc"; done

printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n  displayName: %s\n' "$relay" "$session" >"$home/omp-overlay.yml"
cp "$bridge" "$home/ext/teleflock-bridge.ts"
sed "s/127\.0\.0\.1:18809/127.0.0.1:$mock_port/" "$here/models.yml" >"$agent/models.yml"
cp "$here/config.yml" "$agent/"
repo_at() { # <dir> <title>: a git repo with one commit
  [ -d "$1/.git" ] && return 0
  mkdir -p "$1"
  printf '# %s\n' "$2" >"$1/README.md"
  TF_LAB_CWD="$1" "$run" "$lab" -- sh -c 'git init -q -b main && git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "lab repo"'
}
repo_at "$root/work/api" "Mesh lab: the API (alpha)"
repo_at "$root/work/web" "Mesh lab: the web client (bravo)"
# charlie's project turns omp's cross-instance messaging off (omp's project settings layer).
mkdir -p "$root/work/offline/.omp"
printf '# Agent mesh lab: this project keeps its agents out of the agent mesh.\ntask:\n  crossInstance: false\n' >"$root/work/offline/.omp/config.yml"
repo_at "$root/work/offline" "Mesh lab: offline notes (charlie)"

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
# herdr refuses to install its omp integration while PI_CODING_AGENT_DIR points Pi and omp at one
# dir (the lab's): install it into the lab home's ~/.omp/agent, then copy it into the lab's agent dir.
mkdir -p "$root/home/.omp/agent/extensions" "$agent/extensions"
if inns env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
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
OMP=$omp
OMP_AGENT=$agent
OMP_HOME=$root/home
BRIDGE=$home/ext/teleflock-bridge.ts
WORK_A=$root/work/api
WORK_B=$root/work/web
WORK_C=$root/work/offline
LOGS=$logs
NETNS=$ns
MOCK_PORT=$mock_port
ENV
echo "lab $lab ready ($("$hostd" --version); $(inns "$omp" --version))"
echo "drive: scripts/lab/run $lab -- nsenter --net=$ns bun $here/drive.ts --lab-env $root/lab.env [--out DIR]"
echo "stop:  scripts/lab/stop $lab --purge"
