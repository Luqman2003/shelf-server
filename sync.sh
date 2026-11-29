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

follow_args=()
[[ -n "$SPLIT" ]] && follow_args+=(--split "$SPLIT")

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
  "${LNREADER[@]}" follow "$line" --out "$BOOKS_DIR" "${follow_args[@]}"
  added=$((added + 1))
done < "$LIBRARY_FILE"

echo "==> followed $added new novel(s)"

# Fetch new chapters for everything and rebuild the EPUBs.
echo "==> update --all"
"${LNREADER[@]}" update --all --out "$BOOKS_DIR" "${follow_args[@]}" || \
  "${LNREADER[@]}" update --all

echo "==> done. EPUBs in $BOOKS_DIR:"
find "$BOOKS_DIR" -maxdepth 2 -name '*.epub' -print0 2>/dev/null \
  | xargs -0 -I{} sh -c 'printf "    %6s  %s\n" "$(du -h "{}" | cut -f1)" "$(basename "{}")"'
