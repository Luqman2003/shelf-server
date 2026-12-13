#!/usr/bin/env bash
# The public demo server. See README.md in this folder.
#
#   ./demo.sh up [address]   start it, or restart it after a change
#   ./demo.sh public         open it to the internet with Tailscale Funnel
#   ./demo.sh check          test it at its public address, as the app would
#   ./demo.sh notes          print what App Review needs, password included
#   ./demo.sh private        close it to the internet again
#   ./demo.sh down           stop it, keeping everything
#   ./demo.sh reset          start over: new group, new invite code

set -euo pipefail
cd "$(dirname "$0")"

die() { printf '%s\n' "$*" >&2; exit 1; }
value() { [ ! -f .env ] || sed -n "s/^$1=//p" .env | head -1; }
letters() { head -c 512 /dev/urandom | LC_ALL=C tr -dc "$1" | cut -c1-"$2"; }

# Not 443: that is where a real Shelf server on this machine usually is,
# and turning Funnel on is per port, so it stays private.
PUBLIC_PORT=8443


port() { local p; p=$(value DEMO_PORT); echo "${p:-3400}"; }

tailnet_name() {
  command -v tailscale >/dev/null 2>&1 || return 0
  tailscale status --self --peers=false --json 2>/dev/null |
    tr ',' '\n' | awk -F'"' '/"DNSName"/ {print $4; exit}' | sed 's/\.$//'
}

up() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed."
  docker info >/dev/null 2>&1 || die "Cannot talk to Docker. Is it running?"

  local address="${1:-$(value BASE_URL)}"
  if [ -z "$address" ]; then
    local name; name=$(tailnet_name)
    [ -n "$name" ] || die "Say where it will be reached: ./demo.sh up https://demo.example.com"
    address="https://${name}:${PUBLIC_PORT}"
  fi
  address="${address%/}"

  local admin demo listen
  admin=$(value ADMIN_PASSWORD); demo=$(value DEMO_PASSWORD); listen=$(port)
  # A reviewer may type this by hand on a phone, so: no capitals, nothing
  # that looks like something else, and in groups of four.
  [ -n "$demo" ] || demo=$(letters 'a-hjkmnp-z2-9' 16 | sed 's/..../&-/g; s/-$//')
  [ -n "$admin" ] || admin=$(letters 'A-Za-z0-9' 32)
  (umask 077; printf 'BASE_URL=%s\nDEMO_PORT=%s\nADMIN_PASSWORD=%s\nDEMO_PASSWORD=%s\nDEMO_UID=%s\nDEMO_GID=%s\n' \
    "$address" "$listen" "$admin" "$demo" "$(id -u)" "$(id -g)" > .env)

  # .opdshelf has to be there already: the books are read-only to the
  # catalog, so nothing inside can make the folder its index is mounted on.
  mkdir -p data/books/.opdshelf data/club data/keeper
  docker compose up -d --build

  echo "Filling it with books and a reading group…"
  for _ in $(seq 1 120); do
    if docker compose logs --since 10m keeper 2>/dev/null | grep -q 'ready$'; then
      echo "Running on this machine only, at http://127.0.0.1:${listen}"
      echo "Next: ./demo.sh public"
      return
    fi
    sleep 3
  done
  docker compose logs --tail 5 keeper
  die "Not finished after six minutes. It keeps trying; run ./demo.sh check later."
}

public() {
  command -v tailscale >/dev/null 2>&1 || die "Tailscale is not installed."
  if tailscale serve status 2>/dev/null | grep -q ":${PUBLIC_PORT}" &&
     ! tailscale serve status | grep -A2 ":${PUBLIC_PORT}" | grep -q "127.0.0.1:$(port)"; then
    die "Port ${PUBLIC_PORT} already serves something else. Not touching it."
  fi
  # The first time, Tailscale answers with a link where an admin of the
  # tailnet allows Funnel. Open it, then run this again.
  tailscale funnel --bg --https="${PUBLIC_PORT}" "http://127.0.0.1:$(port)"
}

check() {
  local base demo bad=0; base=$(value BASE_URL); demo=$(value DEMO_PASSWORD)
  [ -n "$base" ] || die "Run ./demo.sh up first."
  expect() {
    local want=$1 what=$2 got; shift 2
    got=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$@" || true)
    if [ "$got" = "$want" ]; then echo "ok    $what"; else echo "FAIL  $what (got $got, wanted $want)"; bad=1; fi
  }
  # On standard input, so the password is not in the process list.
  login() { printf 'user = "reviewer:%s"\n' "$demo"; }
  expect 200 "it answers" "$base/healthz"
  expect 401 "the books need the login" "$base/"
  expect 200 "the reviewer's login works" -K <(login) "$base/"
  expect 403 "the reviewer is kept out of the admin pages" -K <(login) "$base/admin"
  expect 200 "groups answer" "$base/club/healthz"
  local c
  for c in opdshelf club caddy; do
    if docker compose exec -T "$c" wget -q -T 4 -O /dev/null http://1.1.1.1/ 2>/dev/null; then
      echo "FAIL  $c can reach the internet, and so your home network"; bad=1
    else
      echo "ok    $c cannot reach the internet or your home network"
    fi
  done
  case "$base" in https://*) ;; *) echo "note  not https, so an iPhone will refuse it" ;; esac
  [ "$bad" = 0 ] || die "Not ready."
  echo "Ready. The notes for App Review: ./demo.sh notes"
}

case "${1:-}" in
  up) up "${2:-}" ;;
  public) public ;;
  check) check ;;
  notes) docker compose exec -T keeper cat /state/review-notes.txt || die "Not ready yet." ;;
  private) tailscale funnel --https="${PUBLIC_PORT}" off ;;
  down) docker compose down ;;
  reset)
    docker compose down
    # Written by root inside a container, so removed by one. The books
    # stay: they are the slow part and nobody can change them.
    docker run --rm -v "$PWD/data:/data" node:22-alpine sh -c 'rm -rf /data/club /data/keeper'
    up ;;
  *) sed -n '2,11s/^# \{0,1\}//p' "$0"; exit 1 ;;
esac
