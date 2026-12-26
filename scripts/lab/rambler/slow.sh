#!/usr/bin/env bash
# Rambler slow-model lab: Rambler's real path (app core → tf-devserver → tf-hostd → omp → model) with a model that
# reasons for a long time behind omp's smol role at max effort, the shape of the owner's
# `smol: openai-codex/gpt-6-luna:max`. Inside scripts/lab/run <lab>: a lab herdr server, the Rambler lab's mock
# provider (mock.ts: lab-thinker streams its reasoning for --think ms, then answers; lab-tiny answers at once),
# tf-devserver with the lab's tf-hostd as a local host (its ai modules logged at debug) and, with --ui, the UI.
#
# Usage: scripts/lab/rambler/slow.sh <lab> [options]     (options before or after the lab's name)
#   <lab>            [a-z0-9-], at most 18 characters (herdr's socket path must fit sun_path), e.g. rslow
#   --hostd BIN      the tf-hostd the devserver deploys (default /tmp/tf-lab-<lab>/bin-before/tf-hostd)
#   --devserver BIN  the tf-devserver (default /tmp/tf-lab-<lab>/bin-before/tf-devserver)
#   --ui             build the UI once from this worktree (vite build into <root>/ui, about a minute)
#                    and serve it from the devserver: 127.0.0.1:7473, the page's address is URL in lab.env
#   --think MS       how long lab-thinker reasons before it answers (default 45000)
#   --every MS       one reasoning chunk every MS (default 1000)
#   --silent MS      then lab-thinker sends nothing for MS before its answer (default 0)
#
# Starts herdr (session tf-lab-<lab>), the mock (127.0.0.1:18793; omp's roles from config-slow.yml: tiny
# lab-tiny, smol lab-thinker:max, default lab-big), one omp run on tiny (so omp's first start in the lab, which
# unpacks its natives, is not part of the measurements) and tf-devserver (127.0.0.1:7473, data <root>/devserver:
# hosts.json with one `local` host `lab` on relay port 47793; TF_HOSTD_LOG puts tf-hostd's ai modules at debug).
# An earlier run's logs move to <root>/logs-<time>/ first, its hostd.log with them. /tmp/tf-lab-<lab>/lab.env has
# every path, the /ws URL and its token.
#
# Then: bun scripts/lab/rambler/slow.ts <lab> [--before|--after] (Rambler sessions over the devserver's /ws).
# Logs: /tmp/tf-lab-<lab>/logs (mock.log, devserver.log, omp-warmup.log, slow.json; tf-hostd:
# <root>/teleflock/hostd.log). Stop with scripts/lab/stop <lab> (keep the directory: no --purge).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd=""
devserver=""
ui=0
think=45000
every=1000
silent=0
usage() { sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; }
lab=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="${2:?--hostd needs a path}"; shift 2 ;;
    --devserver) devserver="${2:?--devserver needs a path}"; shift 2 ;;
    --ui) ui=1; shift ;;
    --think) think="${2:?--think needs milliseconds}"; shift 2 ;;
    --every) every="${2:?--every needs milliseconds}"; shift 2 ;;
    --silent) silent="${2:?--silent needs milliseconds}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "slow: unknown option $1" >&2; exit 64 ;;
    *)
      [ -z "$lab" ] || { echo "slow: one lab name only ($lab, $1)" >&2; exit 64; }
      lab="$1"
      shift ;;
  esac
done
[ -n "$lab" ] || { usage >&2; exit 64; }
[[ "$lab" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "slow: bad lab name '$lab' (use [a-z0-9-])" >&2; exit 64; }
[ "${#lab}" -le 18 ] || { echo "slow: lab name $lab is too long for herdr's socket path (18 characters at most)" >&2; exit 64; }
[[ "$think" =~ ^[0-9]+$ && "$every" =~ ^[0-9]+$ && "$every" -gt 0 && "$silent" =~ ^[0-9]+$ ]] || { echo "slow: --think, --every and --silent take milliseconds" >&2; exit 64; }

root="/tmp/tf-lab-$lab"
hostd="$(readlink -f "${hostd:-$root/bin-before/tf-hostd}")"
devserver="$(readlink -f "${devserver:-$root/bin-before/tf-devserver}")"
[ -x "$hostd" ] || { echo "slow: no tf-hostd at $hostd (--hostd)" >&2; exit 66; }
[ -x "$devserver" ] || { echo "slow: no tf-devserver at $devserver (--devserver)" >&2; exit 66; }

session="tf-lab-$lab"
mock_port=18793
dev_port=7473
relay=47793

port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$mock_port" "$dev_port" "$relay"; do
  port_busy "$p" && { echo "slow: 127.0.0.1:$p is taken (a lab still running? scripts/lab/stop $lab)" >&2; exit 69; }
done

"$run" "$lab" -- true # creates the lab's directories
token="$("$repo/scripts/lab/token" "$root/devserver.token")"
home="$root/home"
agent="$root/omp-agent"
logs="$root/logs"
data="$root/devserver"
hostd_home="$root/teleflock"

# Each run gets its own logs: an earlier run's (and its tf-hostd log) move aside, named after their last change.
if [ -d "$logs" ] && [ -n "$(ls -A "$logs")" ]; then
  old="$root/logs-$(date -r "$logs" +%Y%m%d-%H%M%S)"
  if [ -e "$old" ]; then old="$old-$$"; fi
  mv "$logs" "$old"
  for f in "$hostd_home"/hostd.log*; do
    if [ -e "$f" ]; then mv "$f" "$old/"; fi
  done
  echo "slow: the earlier run's logs are in $old"
fi
mkdir -p "$agent" "$logs" "$data"
cp "$here/config-slow.yml" "$agent/config.yml"
sed "s#127.0.0.1:18781#127.0.0.1:$mock_port#" "$here/models.yml" >"$agent/models.yml"
printf '{"profiles":[{"id":"lab","name":"Lab","kind":"local","herdrSession":"%s","autoConnect":true,"relayPort":%s}]}\n' "$session" "$relay" >"$data/hosts.json"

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
  echo "slow: $what did not come up within ${secs}s" >&2
  return 1
}

start herdr "$logs/herdr.log" herdr --session "$session" server
herdr_up() { "$run" "$lab" -- herdr --session "$session" status server 2>/dev/null | grep -q 'status: running'; }
wait_for "herdr server ($session)" 30 herdr_up

start mock "$logs/mock.out" env "MOCK_PORT=$mock_port" "MOCK_LOG=$logs/mock.log" "MOCK_THINK_MS=$think" "MOCK_THINK_EVERY_MS=$every" "MOCK_SILENT_MS=$silent" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"

# omp's first start in a lab unpacks its native addon (~160 MB): done here, on the fast tiny model, so the
# sessions measure a host's usual omp startup. It also proves the agent dir and the mock answer.
t0=$(date +%s%N)
TF_LAB_CWD="$home" "$run" "$lab" -- timeout 180 sh -c 'printf "<transcript>\nwarm up\n</transcript>" | omp --mode json --no-session --no-tools --no-extensions --no-skills --no-rules --no-lsp --no-title --model @tiny --system-prompt "Lab warm-up: rewrite the spoken ramble."' >"$logs/omp-warmup.log" 2>&1 || true
warm_ms=$((($(date +%s%N) - t0) / 1000000))
grep -q '\[lab-tiny\]' "$logs/omp-warmup.log" || { echo "slow: omp's warm-up on tiny got no answer from the mock (see $logs/omp-warmup.log)" >&2; exit 1; }

# --ui: the UI as the app ships it, built once from this worktree and served by the devserver itself.
serve=()
url=""
if [ "$ui" = 1 ]; then
  echo "slow: building the UI into $root/ui (vite build, about a minute)"
  (cd "$repo" && bunx vite build --outDir "$root/ui" --emptyOutDir) >"$logs/ui-build.log" 2>&1 ||
    { echo "slow: vite build failed (see $logs/ui-build.log)" >&2; exit 1; }
  serve=(--static "$root/ui")
  url="http://127.0.0.1:$dev_port/?token=$token"
fi
# The "before" builds: a tf-devserver before 0.10.3 takes the token on its command line only.
token_arg=(--token-file "$root/devserver.token")
[[ "$("$devserver" --help)" == *--token-file* ]] || token_arg=(--token "$token")
start devserver "$logs/devserver.log" env RUST_LOG="info,tf_client=debug" TF_HOSTD_LOG="info,tf_hostd::ops::ai=debug" \
  "$devserver" --bind "127.0.0.1:$dev_port" --data-dir "$data" --hostd-bin "$hostd" "${token_arg[@]}" ${serve[@]+"${serve[@]}"}
wait_for "tf-devserver (127.0.0.1:$dev_port)" 30 port_busy "$dev_port"

cat >"$root/lab.env" <<EOF
LAB=$lab
ROOT=$root
HOME_DIR=$home
SESSION=$session
HOSTD=$hostd
DEVSERVER=$devserver
HOSTD_HOME=$hostd_home
HOSTD_LOG=$hostd_home/hostd.log
OMP_AGENT=$agent
LOGS=$logs
MOCK_LOG=$logs/mock.log
DATA=$data
THINK_MS=$think
THINK_EVERY_MS=$every
SILENT_MS=$silent
OMP_WARMUP_MS=$warm_ms
ORIGIN=http://127.0.0.1:$dev_port
WS_URL=ws://127.0.0.1:$dev_port/ws
TOKEN=$token
WS=ws://127.0.0.1:$dev_port/ws?token=$token
DEVSERVER_PID=$(cat "$logs/devserver.pid")
URL=$url
EOF
echo "lab $lab ready ($("$hostd" --version))"
printf '  %-10s %s\n' \
  herdr "pid $(cat "$logs/herdr.pid"), session $session, log $logs/herdr.log" \
  mock "pid $(cat "$logs/mock.pid"), 127.0.0.1:$mock_port, lab-thinker reasons ${think} ms, then silent ${silent} ms (log $logs/mock.log)" \
  omp "$agent (config.yml: smol mock/lab-thinker:max, tiny mock/lab-tiny); warm-up ${warm_ms} ms" \
  devserver "pid $(cat "$logs/devserver.pid"), 127.0.0.1:$dev_port ($devserver), data $data, log $logs/devserver.log" \
  hostd "$hostd, home $hostd_home (hostd.log, ai at debug)"
[ -n "$url" ] && echo "page:  $url (Settings → Dictation → Rambler role smol)"
echo "drive: bun scripts/lab/rambler/slow.ts $lab --before|--after"
echo "stop:  scripts/lab/stop $lab"
