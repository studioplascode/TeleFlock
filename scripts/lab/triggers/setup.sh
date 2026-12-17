#!/usr/bin/env bash
# Automation triggers lab setup (architecture §3.11 "Automations: triggers, GitHub watch, API trigger, event
# runs", §3.39 "Best of a fan-out"): a lab herdr server, tf-hostd and real omp on the models lab's mock
# Anthropic provider (scripts/lab/models/mock.ts, one signed-in account with a fake token, so the runs'
# agents start and answer), a git repository whose `origin` is https://github.com/lab/repo.git (never
# fetched: there is no network), and a fake gh (./gh) first on the lab tf-hostd's PATH that plays GitHub's
# REST API for lab/repo from <lab>/gh/{pulls,issues,releases}.json, and a fake glab (./glab) beside it that
# plays GitLab's for gitlab.com's lab/tools/app from <lab>/glab/{mrs,issues,releases,members}.json. Everything
# runs inside scripts/lab/run <lab> and in one network namespace with nothing but loopback.
#
# Usage: scripts/lab/triggers/setup.sh [--hostd BIN] [--fresh] <lab> <relay-port>
#   <lab>          lab name (herdr session tf-lab-<lab>, lab dir /tmp/tf-lab-<lab>)
#   <relay-port>   loopback port of the lab tf-hostd's collab relay (not 47466)
#   --hostd BIN    the tf-hostd to run (default target/TriggersLab/debug/tf-hostd)
#   --fresh        stop the lab and delete /tmp/tf-lab-<lab> first
# Writes /tmp/tf-lab-<lab>/lab.env for drive.ts (and fixes.ts, gitlab.ts). Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
models="$repo/scripts/lab/models"
run="$repo/scripts/lab/run"
hostd="$repo/target/TriggersLab/debug/tf-hostd"
fresh=0
usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] || { usage >&2; exit 64; }
lab="$1"
relay="$2"
[[ "$relay" =~ ^[0-9]+$ ]] || { echo "setup: bad relay port $relay" >&2; exit 64; }
[ "$relay" != 47466 ] || { echo "setup: 47466 is the real tf-hostd's relay port: pick another" >&2; exit 64; }
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
command -v jq >/dev/null || { echo "setup: the fake gh needs jq" >&2; exit 69; }
[ "$fresh" = 1 ] && "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18791
home="$root/teleflock"
agent="$root/omp-agent"
work="$root/work/lab-repo"
logs="$root/logs"
ghdata="$root/gh"
glabdata="$root/glab"
mkdir -p "$root/home" "$root/bin" "$logs" "$ghdata" "$glabdata"
cp "$here/gh" "$root/bin/gh"
cp "$here/glab" "$root/bin/glab"
for f in pulls issues releases; do [ -e "$ghdata/$f.json" ] || echo '[]' >"$ghdata/$f.json"; done
for f in mrs issues releases members; do [ -e "$glabdata/$f.json" ] || echo '[]' >"$glabdata/$f.json"; done
: >"$logs/gh.log"
: >"$logs/glab.log"
# tf-hostd reads PATH from the lab's login shell: the fake gh comes first (scripts/lab/run keeps these
# files once they exist, and gives the shell its own PATH to prepend to).
for rc in .profile .bashrc; do printf 'export PATH="%s/bin:$PATH"\n' "$root" >"$root/home/$rc"; done
"$run" "$lab" -- true # creates the lab's directories
mkdir -p "$home/ext" "$agent" "$work"
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n  displayName: %s\n' "$relay" "$session" >"$home/omp-overlay.yml"
cp "$repo/host/teleflock-bridge/teleflock-bridge.ts" "$home/ext/teleflock-bridge.ts"
cp "$models/models.yml" "$models/config.yml" "$agent/"
printf '# Automation triggers lab repo\n' >"$work/README.md"
[ -d "$work/.git" ] || TF_LAB_CWD="$work" "$run" "$lab" -- sh -c 'git init -q -b main && git config user.name lab && git config user.email lab@example.invalid && git add -A && git commit -qm "lab repo" && git remote add origin https://github.com/lab/repo.git'

# The network namespace every lab process runs in: loopback only. Without the privilege to make one
# (`unshare -n` as a normal user), inside a user namespace that maps the caller's uid to itself.
if unshare -n true 2>/dev/null; then
  setsid nohup "$run" "$lab" -- unshare -n sleep infinity >/dev/null 2>&1 </dev/null &
  userns=0
else
  setsid nohup "$run" "$lab" -- unshare --map-current-user -n --keep-caps sh -c 'ip link set lo up && exec sleep infinity' >/dev/null 2>&1 </dev/null &
  userns=1
fi
echo $! >"$logs/netns.pid"
pid="$(cat "$logs/netns.pid")"
for _ in $(seq 1 100); do [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = sleep ] && [ "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/self/ns/net)" ] && break; sleep 0.1; done
[ "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/self/ns/net)" ] || { echo "setup: the lab's network namespace did not come up" >&2; exit 1; }
ns="/proc/$pid/ns/net"
if [ "$userns" = 1 ]; then
  enter=(nsenter "--user=/proc/$pid/ns/user" "--net=$ns" --preserve-credentials)
else
  enter=(nsenter "--net=$ns")
  nsenter --net="$ns" ip link set lo up
fi
inns() { "$run" "$lab" -- "${enter[@]}" "$@"; }

# One signed-in Anthropic account with a fake token that never expires: the mock serves it every model.
cat >"$root/credentials.json" <<JSON
{"version":1,"credentials":[
 {"provider":"anthropic","credential":{"type":"oauth","access":"lab-token-yes","refresh":"lab-refresh-yes","expires":4102444800000,"email":"mythos@example.test","accountId":"acct_lab_yes","orgId":"org_lab_yes"}}
]}
JSON
inns omp auth import "$root/credentials.json" >"$logs/auth-import.log" 2>&1 || { echo "setup: omp auth import failed (see $logs/auth-import.log)" >&2; exit 1; }

start() { # <name> <log> <command…>
  local name="$1" log="$2"
  shift 2
  setsid nohup "$run" "$lab" -- "${enter[@]}" "$@" >"$log" 2>&1 </dev/null &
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
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.log" "MOCK_PORT=$mock_port" bun "$models/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 "${enter[@]}" bash -c "exec 2>/dev/null 3<>/dev/tcp/127.0.0.1/$mock_port"
# The fake gh first on the daemon's own PATH too (its login shell's PATH comes from .profile above).
start hostd "$logs/hostd.stderr" bash -c "PATH=$root/bin:\$PATH TF_HOSTD_LOG=info,tf_hostd::automations=debug,tf_hostd::bestof=debug exec $hostd --relay-port $relay daemon"
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"
inns bash -lc 'command -v gh' | grep -qx "$root/bin/gh" || { echo "setup: the fake gh is not first on the lab login shell's PATH" >&2; exit 1; }
inns bash -lc 'command -v glab' | grep -qx "$root/bin/glab" || { echo "setup: the fake glab is not first on the lab login shell's PATH" >&2; exit 1; }

cat >"$root/lab.env" <<ENV
LAB=$lab
ROOT=$root
SESSION=$session
RELAY_PORT=$relay
HOSTD=$hostd
HOSTD_HOME=$home
OMP_AGENT=$agent
WORK=$work
LOGS=$logs
GH_DATA=$ghdata
GH_LOG=$logs/gh.log
GLAB_DATA=$glabdata
GLAB_LOG=$logs/glab.log
MOCK_LOG=$logs/mock.log
NETNS=$ns
NSENTER='${enter[*]}'
MOCK_PORT=$mock_port
ENV
echo "lab $lab ready ($("$hostd" --version)); drive: scripts/lab/run $lab -- ${enter[*]} bun $here/drive.ts --lab-env $root/lab.env"
