#!/usr/bin/env bash
# Git hosting lab (architecture §3.41): GitHub and GitLab side by side on one lab host, inside
# scripts/lab/run forge. A lab herdr server with a workspace in each of two repositories' linked
# worktrees: `gl-app` (origin https://code.example.org/lab/sub/app.git, a self-managed GitLab host
# that only the lab's glab config names) on branch feat/ship, and `gh-app` (origin
# https://github.com/lab/app.git) on branch feat/gh; fake `glab` and `gh` (./glab, ./gh) first on the
# lab tf-hostd's PATH. drive.ts then attaches a lab tf-hostd and plays the app: the board's repositories
# and Host setup's Git hosting facts, glab's sign-in status, the Ship panel's status, create and merge
# of the merge request (pinned to the head), and the GitHub repository still through gh.
#
# Usage: scripts/lab/forge/setup.sh [--hostd BIN] [--fresh]
#   --hostd BIN   the tf-hostd build to copy into the lab (default $CARGO_TARGET_DIR/debug/tf-hostd, else
#                 target/debug/tf-hostd); the lab runs only its copy (<lab>/bin/tf-hostd), whose source
#                 and sha256 lab.env records
#   --fresh       stop the lab and delete /tmp/tf-lab-forge first
# Then: scripts/lab/run forge -- bun scripts/lab/forge/drive.ts
# Stop: scripts/lab/stop forge --purge
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="${CARGO_TARGET_DIR:-$repo/target}/debug/tf-hostd"
fresh=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    *) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64 ;;
  esac
done
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
command -v jq >/dev/null || { echo "setup: needs jq" >&2; exit 69; }
lab=forge
root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
[ "$fresh" = 1 ] && { "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true; }

mkdir -p "$root/home" "$root/bin" "$root/logs" "$root/glab" "$root/gh"
cp "$here/glab" "$here/gh" "$root/bin/"
# Launch only a copy: the shared target dir can be rebuilt by anyone at any moment.
cp "$hostd" "$root/bin/tf-hostd"
: >"$root/logs/glab.log"
: >"$root/logs/gh.log"
# The daemon reads PATH from the lab's login shell: the fakes come first (scripts/lab/run keeps these
# files once they exist).
for rc in .profile .bashrc; do printf 'export PATH="%s/bin:$PATH"\n' "$root" >"$root/home/$rc"; done
"$run" "$lab" -- true

fixtures="$repo/crates/tf-hostd/src/forge/testdata"
echo '[]' >"$root/glab/mrs.json"
cp "$fixtures/glab-mr-open.json" "$root/glab/mr-template.json"
cp "$fixtures/glab-jobs.json" "$root/glab/jobs.json"
jq -c '.number = 12 | .title = "Lab: GitHub change" | .headRefName = "feat/gh" | .url = "https://github.com/lab/app/pull/12"' \
  "$repo/crates/tf-hostd/src/ops/pulls/testdata/pr-view-open.json" >"$root/gh/pr.json"

src="$root/home/src"
mkdir -p "$src"
TF_LAB_CWD="$src" "$run" "$lab" -- bash -c '
  set -e
  # glab knows the self-managed host only through its config (no "gitlab" in the name).
  for dir in "$HOME/.config/glab-cli" "$XDG_CONFIG_HOME/glab-cli"; do
    mkdir -p "$dir"
    printf "git_protocol: https\nhosts:\n    code.example.org:\n        api_protocol: https\n        api_host: code.example.org\n        token: glpat-lab-not-a-token\n        user: labuser\n" >"$dir/config.yml"
    chmod 600 "$dir/config.yml"
  done
  repo() { # <dir> <origin> <branch>
    mkdir -p "$1"
    (cd "$1" && git init -q -b main && echo "# $1" >README.md && git add -A \
      && git -c user.name=lab -c user.email=lab@example.invalid commit -qm init && git remote add origin "$2")
    git -C "$1" worktree add -q -b "$3" "$PWD/$1-wt/$(basename "$3")" main
    (cd "$1-wt/$(basename "$3")" && echo change >"$(basename "$3").txt" && git add -A \
      && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "Lab change on $3")
  }
  repo gl-app https://code.example.org/lab/sub/app.git feat/ship
  repo gh-app https://github.com/lab/app.git feat/gh
' >"$root/logs/repos.log" 2>&1

setsid nohup "$run" "$lab" -- herdr --session "$session" server >"$root/logs/herdr.log" 2>&1 </dev/null &
for _ in $(seq 1 120); do
  "$run" "$lab" -- herdr --session "$session" status server 2>/dev/null | grep -q 'status: running' && break
  sleep 0.25
done
for w in gl-app-wt/ship gh-app-wt/gh; do
  "$run" "$lab" -- herdr --session "$session" workspace create --cwd "$src/$w" --label "${w%%-wt/*}" --no-focus >/dev/null
done

cat >"$root/lab.env" <<EOF
HOSTD=$root/bin/tf-hostd
HOSTD_FROM=$hostd
HOSTD_SHA256=$(sha256sum "$root/bin/tf-hostd" | cut -d' ' -f1)
HOSTD_BUILT=$(date -u -r "$hostd" +%FT%TZ)
SESSION=$session
RELAY_PORT=47791
HOSTD_HOME=$root/teleflock
LOGS=$root/logs
LAB=$root
SRC=$src
EOF
echo "lab $lab ready: $src/{gl-app,gh-app}; herdr session $session; env $root/lab.env"
