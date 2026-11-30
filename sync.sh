#!/usr/bin/env bash
# Shelf — pull every novel in library.txt and (re)build its EPUB into ./books.
#
# Safe to re-run: `follow` is skipped for novels already in the lnreader
# library, and `update` only fetches chapters that are new.
#
# Requires Node >= 22.  Run it on the box that serves OPDS.

set -euo pipefail

cd "$(dirname "$0")"

# Optional per-host environment: where Node lives and where npm and
# lnreader keep their caches. Point them at the data volume when $HOME
# is small or on a different disk.
# shellcheck source=/dev/null
[[ -f ./env.sh ]] && . ./env.sh

LNREADER=(npx -y @lnreader/cli@latest)
BOOKS_DIR="${BOOKS_DIR:-$PWD/books}"
LIBRARY_FILE="${LIBRARY_FILE:-$PWD/library.txt}"
# Chapters per EPUB. On sources where one "chapter" is a whole volume,
# 1 gives you one file per volume. Empty = a single EPUB per novel.
SPLIT="${SPLIT:-}"

mkdir -p "$BOOKS_DIR"

if [[ ! -f "$LIBRARY_FILE" ]]; then
  echo "no $LIBRARY_FILE" >&2
  exit 1
fi

node --version >/dev/null 2>&1 || { echo "node not found" >&2; exit 1; }

major=$(node -p 'process.versions.node.split(".")[0]')
if (( major < 22 )); then
  echo "node >= 22 required, found $(node -v)" >&2
  exit 1
fi

echo "==> library: $BOOKS_DIR"

# Novels already followed, so a re-run does not re-add them.
followed=$("${LNREADER[@]}" list --json 2>/dev/null || echo '[]')

# Expanded through `${a[@]+...}` at the call sites below: a bare
# `"${a[@]}"` on an empty array is an unbound variable under `set -u` on
# bash 3.2, which is what macOS still ships. Linux bash 5 does not care,
# so this only ever bit someone running the script standalone on a Mac.
follow_args=()
[[ -n "$SPLIT" ]] && follow_args+=(--split "$SPLIT")

# lnreader exits non-zero if *any* chapter failed, even when it went on
# to build the EPUB and said so — "65 of 67 new chapters delivered; 2
# failed and will be retried next update". On scraped sources that is
# the ordinary outcome, not a failure: the book is on the shelf and the
# stragglers arrive next run.
#
# Under `set -e` that exit code ended the script. One flaky novel took
# the whole run with it — the novels after it in library.txt were never
# fetched, the update never ran, the EPUBs were never split — and
# systemd then painted the unit red over a sync that had done its job.
#
# So exit codes are collected here rather than obeyed. A run fails only
# on the things that genuinely stop it, which are checked up front.
partial=0

lnreader() {
  local label=$1
  shift
  local code=0
  "$@" || code=$?
  if (( code != 0 )); then
    partial=$((partial + 1))
    echo "    ! $label exited $code — partial, continuing"
  fi
  return 0
}

added=0
while IFS= read -r line || [[ -n "$line" ]]; do
  line="${line%%#*}"
  line="$(echo "$line" | xargs || true)"
  [[ -z "$line" ]] && continue

  if printf '%s' "$followed" | grep -qF -- "$line"; then
    echo "--> already followed: $line"
    continue
  fi

  echo "--> follow: $line"
  lnreader "follow $line" "${LNREADER[@]}" follow "$line" --out "$BOOKS_DIR" ${follow_args[@]+"${follow_args[@]}"}
  added=$((added + 1))
done < "$LIBRARY_FILE"

echo "==> followed $added new novel(s)"

# Fetch new chapters for everything and rebuild the EPUBs.
#
# No `--out` and no `--split`: `update` accepts neither, and passing
# either makes it exit immediately with "unknown option". Each novel's
# output directory is chosen by `follow` and stored in the CLI's own
# library, so update already writes to the right place.
#
# This line used to be `update --all --out "$BOOKS_DIR" || update --all`
# and the first half never ran -- the fallback did every sync this
# server has ever done. Removing it looked like deleting a pointless
# retry and in fact deleted the only call that worked.
echo "==> update --all"
lnreader "update --all" "${LNREADER[@]}" update --all

# Some sources publish a whole volume as one "chapter", which lands as a
# single spine file holding twenty chapters and a table of contents with
# one entry per volume. This cuts those books at their headings. It only
# touches books that need it, and running it twice is a no-op.
#
# Needs fflate, which lives in discover/node_modules; the compose stack
# has it in the image. Standalone, install it once and this step starts
# working — it is a navigation nicety, not part of fetching the book, so
# not having it is a note rather than a failure.
echo "==> chapters"
if ! node "$(dirname "$0")/discover/chapterize.mjs" "$BOOKS_DIR" 2>/dev/null; then
  echo "    skipped (run: npm install --prefix discover)"
fi

if (( partial > 0 )); then
  echo "==> $partial step(s) reported failed chapters; they retry next run"
fi

# Record which source each book came from, so anything shared between
# people can agree on which text it is pointing at.
echo "==> source refs"
if ! node "$(dirname "$0")/discover/stamp.mjs" 2>/dev/null; then
  echo "    skipped (run: npm install --prefix discover)"
fi

echo "==> done. EPUBs in $BOOKS_DIR:"
find "$BOOKS_DIR" -maxdepth 2 -name '*.epub' -print0 2>/dev/null \
  | xargs -0 -I{} sh -c 'printf "    %6s  %s\n" "$(du -h "{}" | cut -f1)" "$(basename "{}")"'
