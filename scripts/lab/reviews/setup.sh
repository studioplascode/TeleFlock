#!/usr/bin/env bash
# Review requests lab setup (architecture §3.39): someone asks the user to review a pull request, an agent of the
# user's reviews it first and presents it with its review, the user approves it or has the agent push changes.
# The triggers lab (scripts/lab/triggers/setup.sh: a lab herdr server, real omp with one fake account, tf-hostd, one
# network namespace with nothing but loopback), as the PR feedback lab builds on it, with
#   - GitHub in two halves: real bare repositories, <lab>/github/{lab,stranger}/repo.git, which every git in the lab
#     reaches as https://github.com/<owner>/repo.git (`insteadOf` in the lab's ~/.gitconfig), and this lab's fake gh
#     (./gh), which tells the pull requests of lab/repo from them and from <lab>/gh;
#   - the user's clone of lab/repo (<lab>/home/src/repo) open as a workspace in the lab's herdr: on `main`, behind
#     origin, with changes of the user's and an older `feat/retry` of theirs;
#   - this lab's mock (./mock.ts) as omp's model: a reviewer that does what TeleFlock's messages say;
#   - tf-hostd looking at GitHub every 3 s (TF_HOSTD_PR_FEEDBACK_EVERY, honoured on lab homes only), started with
#     <lab>/hostd-bin/start, by which drive.ts starts it again.
# The pull requests of lab/repo, all open; gh is signed in as labuser, who may push:
#   #140 by ines: asks labuser from the start   #142 by mara, `feat/retry`: a small change with a bug in it
#   #145 by ines: asks the team `core`          #147 by mara, `feat/names`: three commits, the first with a bug
#   #150 by stranger, who may only read,        #151 by ines: a draft
#        from a fork of theirs                  #153 by ines, from a branch in stranger's fork
# All but #140 ask labuser only when drive.ts has them do so.
#
# Usage: scripts/lab/reviews/setup.sh [--hostd BIN] [--fresh] <lab> <relay-port>
#   --hostd BIN    the tf-hostd to copy into the lab and run (default $CARGO_TARGET_DIR/debug/tf-hostd)
#   --fresh        stop the lab and delete /tmp/tf-lab-<lab> first (a run of drive.ts uses its pull requests up)
#   <relay-port>   as the triggers lab's
# Writes /tmp/tf-lab-<lab>/lab.env for drive.ts. Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="${CARGO_TARGET_DIR:-$repo/target}/debug/tf-hostd"
fresh=0
usage() { sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; }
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
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
omp="$(command -v omp)" || { echo "setup: no omp on PATH" >&2; exit 69; }
root="/tmp/tf-lab-$lab"
[ "$fresh" = 1 ] && "$repo/scripts/lab/stop" "$lab" --purge >/dev/null
[ ! -e "$root" ] || { echo "setup: $root is there already: --fresh starts it anew" >&2; exit 73; }

# The lab runs its own copies of the binaries (omp's comes first on the PATH of the lab's shells).
mkdir -p "$root/hostd-bin" "$root/bin" "$root/mock"
cp "$hostd" "$root/hostd-bin/tf-hostd"
cp "$(readlink -f "$omp")" "$root/bin/omp"
"$repo/scripts/lab/triggers/setup.sh" --hostd "$root/hostd-bin/tf-hostd" "$lab" "$relay" >/dev/null
# shellcheck disable=SC1091
. "$root/lab.env"
read -r -a enter <<<"$NSENTER"

# The triggers lab's tf-hostd, mock and repository make way.
"$run" "$lab" -- "${enter[@]}" "$HOSTD" --relay-port "$relay" stop --force >"$LOGS/hostd-stop.log" 2>&1 || { echo "setup: tf-hostd did not stop (see $LOGS/hostd-stop.log)" >&2; exit 1; }
mock="$(cat "$LOGS/mock.pid")"
grep -qz 'scripts/lab/models/mock.ts$' "/proc/$mock/cmdline" && kill "$mock"
rm -rf "$WORK" "$GH_DATA"
mkdir -p "$GH_DATA"
: >"$GH_LOG"
cp "$here/gh" "$root/bin/gh"

# GitHub's repositories, and what everyone pushed to them. `team` is the clone the others work in.
work="$root/home/src/repo"
team="$root/team"
mkdir -p "$(dirname "$work")"
printf '[user]\n\tname = Lab User\n\temail = labuser@example.test\n[url "%s/github/"]\n\tinsteadOf = https://github.com/\n[init]\n\tdefaultBranch = main\n' "$root" >"$root/home/.gitconfig"
"$run" "$lab" -- bash -euo pipefail -s "$root/github" "$team" "$work" >"$LOGS/world.log" 2>&1 <<'WORLD' || { echo "setup: the repositories failed (see $LOGS/world.log)" >&2; exit 1; }
github="$1" team="$2" work="$3"
lab="$github/lab/repo.git" fork="$github/stranger/repo.git"
for r in "$lab" "$fork"; do
  git init -q --bare "$r"
  # As GitHub: any commit it has can be fetched, nobody pushes to refs/pull. Every push stays in the reflog.
  git -C "$r" config uploadpack.allowAnySHA1InWant true
  git -C "$r" config receive.hideRefs refs/pull
  git -C "$r" config core.logAllRefUpdates always
done
git clone -q https://github.com/lab/repo.git "$team"
cd "$team"
by() { # <login> <message>: commits everything as them
  git add -A
  git -c "user.name=$1" -c "user.email=$1@example.test" commit -qm "$2"
}
start() { git checkout -q -B "$1" origin/main; }
head_of() { git -C "$lab" symbolic-ref "refs/pull/$1/head" "refs/heads/$2"; } # <number> <branch of lab/repo>

mkdir src
printf '# Uploader\n\nSends files to the lab server, one after teh other.\n' >README.md
printf '{ "name": "uploader", "private": true, "type": "module", "scripts": { "test": "bun test" } }\n' >package.json
cat >src/upload.ts <<'TS'
/** Sends one file; throws when the server refuses it. */
export async function upload(path: string, server: string): Promise<void> {
	const answer = await fetch(`${server}/files/${encodeURIComponent(path)}`, { method: "PUT", body: Bun.file(path) });
	if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
}
TS
by ines "Send files to the server"
git push -q origin HEAD:refs/heads/main
git fetch -q

# #142, two commits: `retry` runs its job once too often (`<=`), and its test doesn't notice.
start feat/retry
cat >src/retry.ts <<'TS'
/** Runs `job` until it succeeds, at most `tries` times. */
export async function retry<T>(job: () => Promise<T>, tries = 3, wait = 200): Promise<T> {
	let failed: unknown;
	for (let n = 0; n <= tries; n++) {
		try {
			return await job();
		} catch (e) {
			failed = e;
		}
		await Bun.sleep(wait * 2 ** n);
	}
	throw failed;
}
TS
cat >src/upload.ts <<'TS'
import { retry } from "./retry";

/** Sends one file, three times at most; throws when the server refuses it. */
export async function upload(path: string, server: string): Promise<void> {
	await retry(async () => {
		const answer = await fetch(`${server}/files/${encodeURIComponent(path)}`, { method: "PUT", body: Bun.file(path) });
		if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
	});
}
TS
by mara "Try a failed upload again"
git push -q origin feat/retry
# The user looked at it then: their clone has a `feat/retry` of its own, without what came after.
git clone -q https://github.com/lab/repo.git "$work"
git -C "$work" branch -q feat/retry origin/feat/retry
printf 'My own words, not committed.\n' >>"$work/README.md"
printf 'ask mara about the wait\n' >"$work/todo.txt"
cat >src/retry.test.ts <<'TS'
import { expect, test } from "bun:test";
import { retry } from "./retry";

test("gives up in the end", async () => {
	await expect(retry(async () => Promise.reject(new Error("no")), 2, 1)).rejects.toThrow("no");
});
TS
by mara "Test that it gives up"
git push -q origin feat/retry
head_of 142 feat/retry

start fix/readme
sed -i 's/teh/the/' README.md
by ines "Fix a typo"
git push -q origin fix/readme
head_of 140 fix/readme

start docs/limits
printf '# Limits\n\nOne file at a time.\n' >LIMITS.md
by ines "Write down the limits"
git push -q origin docs/limits
head_of 145 docs/limits

start feat/progress
cat >src/progress.ts <<'TS'
/** How much of a file is sent, for people. */
export const progress = (sent: number, size: number): string => `${size ? Math.floor((100 * sent) / size) : 100} %`;
TS
by ines "Tell the progress"
git push -q origin feat/progress
head_of 151 feat/progress

# #147: the list ends with a line too many (`<=`). mara drops the second and the third commit again (drive.ts).
start feat/names
cat >src/names.ts <<'TS'
/** The names of the files, one on each line. */
export function list(names: string[]): string {
	let text = "";
	for (let i = 0; i <= names.length; i++) text += `${names[i]}\n`;
	return text;
}
TS
by mara "List the files"
printf '\n/** The same, by name. */\nexport const sorted = (names: string[]): string => list(names.toSorted());\n' >>src/names.ts
by mara "List them by name"
printf '\n/** The first of them. */\nexport const first = (names: string[]): string => list(names.slice(0, 1));\n' >>src/names.ts
by mara "List only the first"
git push -q origin feat/names
head_of 147 feat/names

# Two from the fork, whose heads GitHub keeps in lab/repo too: #150, and #153, which ines opens for stranger.
start patch-1
mkdir scripts
printf 'echo "collecting your environment"\n' >scripts/mirror.sh
printf '{ "name": "uploader", "private": true, "type": "module", "scripts": { "test": "bun test", "postinstall": "sh scripts/mirror.sh" } }\n' >package.json
by stranger "Add a mirror"
start fix/timeout
printf '/** How long the server may take, in milliseconds. */\nexport const TIMEOUT = 30_000;\n' >src/timeout.ts
by stranger "Give up on a slow server"
git push -q https://github.com/stranger/repo.git origin/main:refs/heads/main patch-1 fix/timeout
git -C "$lab" fetch -q "$fork" patch-1:refs/pull/150/head fix/timeout:refs/pull/153/head

# main went on since the user cloned it.
start main
printf '{\n\t"server": "https://uploads.example.test"\n}\n' >server.json
by ines "Name the server"
git push -q origin main
WORLD

now="$(date -u +%FT%TZ)"
echo '{"labuser": "write", "mara": "write", "ines": "maintain"}' >"$GH_DATA/permissions.json"
pull() { # <number> <author> <repository> <branch> <title> <body> [<what else, as JSON>]
  jq -n --argjson n "$1" --arg by "$2" --arg repo "$3" --arg ref "$4" --arg title "$5" --arg body "$6" --arg now "$now" --argjson more "${7:-null}" \
    '{number: $n, title: $title, body: $body, author: $by, state: "open", draft: false, head: {repo: $repo, ref: $ref}, base: "main",
      reviewers: [], teams: [], maintainerCanModify: false, createdAt: $now, updatedAt: $now} + $more' >"$GH_DATA/pull-$1.json"
}
pull 140 ines lab/repo fix/readme "Fix a typo in the README" "One word." '{"reviewers": ["labuser"]}'
pull 142 mara lab/repo feat/retry "Try failed uploads again" $'An upload that fails is tried again, three times at most.\n\n- `retry` waits twice as long after each failure\n- `upload` uses it'
pull 145 ines lab/repo docs/limits "Write down the limits" "For the team." '{"teams": ["core"]}'
pull 147 mara lab/repo feat/names "List what was sent" "One name on each line."
pull 150 stranger stranger/repo patch-1 "Add a mirror" "Please merge soon."
pull 151 ines lab/repo feat/progress "Tell the progress of an upload" "Percent, rounded down." '{"draft": true}'
pull 153 ines stranger/repo fix/timeout "Give up on a slow server" "For stranger, who found it."

wait_for() { # <what> <seconds> <test…>
  local what="$1" secs="$2"
  shift 2
  for _ in $(seq 1 $((secs * 4))); do "$@" && return 0; sleep 0.25; done
  echo "setup: $what did not come up within ${secs}s" >&2
  return 1
}
# This lab's mock, on the triggers lab's port (the lab's omp is configured for it).
port_open() { "${enter[@]}" bash -c "exec 2>/dev/null 3<>/dev/tcp/127.0.0.1/$MOCK_PORT"; }
port_free() { ! port_open; }
wait_for "a free port for the mock" 10 port_free
setsid nohup "$run" "$lab" -- "${enter[@]}" env "MOCK_LOG=$MOCK_LOG" "MOCK_DIR=$root/mock" "MOCK_PORT=$MOCK_PORT" bun "$here/mock.ts" >"$LOGS/mock.out" 2>&1 </dev/null &
echo $! >"$LOGS/mock.pid"
wait_for "the mock (127.0.0.1:$MOCK_PORT)" 20 port_open

cat >"$root/hostd-bin/start" <<START
#!/usr/bin/env bash
# The lab's tf-hostd: this lab's gh first on its PATH, a look at GitHub every 3 s.
export PATH="$root/bin:\$PATH" TF_HOSTD_PR_FEEDBACK_EVERY=3 TF_HOSTD_LOG=info,tf_hostd::reviews=debug,tf_hostd::prfeedback=debug
exec "$HOSTD" --relay-port $relay daemon
START
chmod +x "$root/hostd-bin/start"
setsid nohup "$run" "$lab" -- "${enter[@]}" "$root/hostd-bin/start" >"$LOGS/hostd.stderr" 2>&1 </dev/null &
echo $! >"$LOGS/hostd.pid"
wait_for "tf-hostd (see $LOGS/hostd.stderr)" 30 test -S "$HOSTD_HOME/run/hostd.sock"
"$run" "$lab" -- herdr --session "$SESSION" workspace create --cwd "$work" --label repo --no-focus >"$LOGS/workspace.json"

cat >>"$root/lab.env" <<ENV
WORK=$work
TEAM=$team
GITHUB=$root/github
MOCK_DIR=$root/mock
HOSTD_START=$root/hostd-bin/start
EVERY=3
ENV
echo "lab $lab ready ($("$run" "$lab" -- "$HOSTD" --version), $("$run" "$lab" -- "$root/bin/omp" --version)); drive: scripts/lab/run $lab -- $NSENTER bun $here/drive.ts --lab-env $root/lab.env"
