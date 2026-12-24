#!/usr/bin/env bash
# Pull request review lab (architecture §3.40): the agent tools lab's stack (scripts/lab/agenttools/setup.sh:
# herdr, the mock provider, omp, tf-devserver, tf-hostd, inside scripts/lab/run <lab>) with the fake gh
# (./gh) and the fake glab (./glab) in the lab's bin, first on tf-hostd's PATH, and their data: lab/repo's
# settings and three pull requests, #8 stacked on #7, a picture in #7's description (from tf-hostd's
# fixtures, crates/tf-hostd/src/ops/pulls/testdata); GitLab merge request !7 of gitlab.example.com/lab/repo
# (from crates/tf-hostd/src/forge/testdata and ops/pulls/testdata), an uploaded picture in its description, a
# checkout of it whose origin is that project (<lab home>/src/gitlab-lab, the merge request's commits in it),
# and glab's config naming the host.
#
# Usage: scripts/lab/pulls/setup.sh [--hostd BIN] [--devserver BIN] <lab>    (lab: atl-<name>, ≤ 18 characters)
# Then: bun scripts/lab/pulls/drive.ts <lab>; gh's calls: /tmp/tf-lab-<lab>/logs/gh.log, glab's: glab.log.
# Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
fixtures="$repo/crates/tf-hostd/src/ops/pulls/testdata"
forge_fixtures="$repo/crates/tf-hostd/src/forge/testdata"
pass=()
while [ $# -gt 1 ]; do pass+=("$1"); shift; done
lab="${1:?usage: setup.sh [--hostd BIN] [--devserver BIN] <lab>}"
command -v jq >/dev/null || { echo "setup: needs jq" >&2; exit 69; }
root="/tmp/tf-lab-$lab"
asset=0f9b2c34-5d6e-4f70-8192-a3b4c5d6e7f8
secret=66dbcd21ec5d24ed6ea225176098d52b
mkdir -p "$root/bin" "$root/gh/assets" "$root/glab/uploads/$secret" "$root/logs"
# One pixel each, as the forge would send a screenshot.
png=iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==
printf '%s' "$png" | base64 -d >"$root/gh/assets/$asset"
printf '%s' "$png" | base64 -d >"$root/glab/uploads/$secret/shot.png"
cp "$here/gh" "$root/bin/gh"
cp "$here/glab" "$root/bin/glab"
: >"$root/logs/gh.log"
: >"$root/logs/glab.log"
jq -c '.nameWithOwner = "lab/repo" | .url = "https://github.com/lab/repo"' "$fixtures/repo-view.json" >"$root/gh/repo.json"
pr() { # <number> <title> <head branch> <base branch> <head commit>
  jq -c --argjson n "$1" --arg t "$2" --arg h "$3" --arg b "$4" --arg o "$5" \
    '.number = $n | .title = $t | .headRefName = $h | .baseRefName = $b | .headRefOid = $o | .url = "https://github.com/lab/repo/pull/\($n)"' \
    "$fixtures/pr-view-open.json" >"$root/gh/pr-$1.json"
}
pr 7 "Lab: first change" lab/first main 7777777aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
pr 8 "Lab: second change" lab/second lab/first 8888888bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
pr 9 "Lab: third change" lab/third main 9999999cccccccccccccccccccccccccccccccccc
jq -c --arg src "https://github.com/user-attachments/assets/$asset" \
  '.body = "The first change.\n\n<img width=\"1080\" height=\"2400\" alt=\"The lab\" src=\"\($src)\" />"' "$root/gh/pr-7.json" >"$root/gh/pr-7.json.tmp" && mv "$root/gh/pr-7.json.tmp" "$root/gh/pr-7.json"
printf 'diff --git a/src/lab.txt b/src/lab.txt\nnew file mode 100644\n--- /dev/null\n+++ b/src/lab.txt\n@@ -0,0 +1 @@\n+lab\n' >"$root/gh/pr-7.diff"

# GitLab: a checkout of gitlab.example.com/lab/repo on branch lab/gitlab, one commit ahead of main (the
# merge request's head), made inside the lab.
run="$repo/scripts/lab/run"
"$run" "$lab" -- true # creates the lab's directories
gitlab_work="$root/home/src/gitlab-lab"
if [ ! -d "$gitlab_work/.git" ]; then
  mkdir -p "$gitlab_work"
  TF_LAB_CWD="$gitlab_work" "$run" "$lab" -- sh -c '
    set -e
    git init -q -b main
    git remote add origin https://gitlab.example.com/lab/repo.git
    printf "# GitLab lab\n" >README.md
    git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "gitlab lab"
    git checkout -q -b lab/gitlab
    mkdir -p src && printf "gitlab lab\n" >src/gitlab.txt
    git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "Lab: GitLab change"' >"$root/logs/gitlab-repo.log" 2>&1
fi
base="$(TF_LAB_CWD="$gitlab_work" "$run" "$lab" -- git rev-parse main)"
head="$(TF_LAB_CWD="$gitlab_work" "$run" "$lab" -- git rev-parse lab/gitlab)"
mkdir -p "$root/home/.config/glab-cli"
printf 'hosts:\n  gitlab.example.com:\n    token: glpat-lab-0123456789\n    api_protocol: https\n    git_protocol: https\n' >"$root/home/.config/glab-cli/config.yml"
chmod 600 "$root/home/.config/glab-cli/config.yml"
rm -f "$root/glab/MERGE_FAIL"
jq -c --arg base "$base" --arg head "$head" --arg shot "/uploads/$secret/shot.png" '
  .iid = 7 | .project_id = 42 | .source_project_id = 42 | .target_project_id = 42
  | .title = "Lab: GitLab change" | .draft = false | .work_in_progress = false
  | .description = "One file.\n\n![shot](\($shot)){width=600 height=400}"
  | .source_branch = "lab/gitlab" | .target_branch = "main" | .sha = $head
  | .diff_refs = {base_sha: $base, head_sha: $head, start_sha: $base}
  | .detailed_merge_status = "mergeable" | .has_conflicts = false | .changes_count = "1"
  | .web_url = "https://gitlab.example.com/lab/repo/-/merge_requests/7"
  | .references.full = "lab/repo!7"
  | .head_pipeline.sha = $head | .pipeline.sha = $head
  | .head_pipeline.web_url = "https://gitlab.example.com/lab/repo/-/pipelines/901"' \
  "$forge_fixtures/glab-mr-open.json" >"$root/glab/mr-7.json"
jq -c '.iid = 7' "$fixtures/glab-approvals.json" >"$root/glab/approvals-7.json"
sed 's#lab/sub/repo#lab/repo#g' "$forge_fixtures/glab-jobs.json" | jq -c . >"$root/glab/jobs-901.json"
jq -c '.path_with_namespace = "lab/repo" | .name_with_namespace = "lab / repo" | .web_url = "https://gitlab.example.com/lab/repo" | .merge_method = "merge"' \
  "$fixtures/glab-project.json" >"$root/glab/project.json"
printf '[{"old_path":"src/gitlab.txt","new_path":"src/gitlab.txt","a_mode":"0","b_mode":"100644","new_file":true,"renamed_file":false,"deleted_file":false,"diff":"@@ -0,0 +1 @@\\n+gitlab lab\\n"}]\n' >"$root/glab/diffs-7.json"
exec "$repo/scripts/lab/agenttools/setup.sh" "${pass[@]}" "$lab"
