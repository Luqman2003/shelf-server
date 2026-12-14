#!/usr/bin/env bash
# The push relay on a machine of your own. See README.md in this folder.
#
#   ./relay.sh up [address]   start it, or restart it after a change
#   ./relay.sh public         open it to the internet with Tailscale Funnel
#   ./relay.sh check          test it, and whether Apple accepts the key
#   ./relay.sh private        close it to the internet again
#   ./relay.sh down           stop it, keeping its settings

set -euo pipefail
cd "$(dirname "$0")"

die() { printf '%s\n' "$*" >&2; exit 1; }
value() { [ ! -f .env ] || sed -n "s/^$1=//p" .env | head -1; }

# Funnel allows these and 443, which is where a real Shelf server on this
# machine usually is. The demo asks for 8443 first, so this asks last.
PUBLIC_PORTS="10000 8443"

port() { local p; p=$(value RELAY_PORT); echo "${p:-3410}"; }

tailnet_name() {
  command -v tailscale >/dev/null 2>&1 || return 0
  tailscale status --self --peers=false --json 2>/dev/null |
    tr ',' '\n' | awk -F'"' '/"DNSName"/ {print $4; exit}' | sed 's/\.$//'
}

# Whose a public port is on this machine: free, ours or taken.
holder() {
  tailscale serve status 2>/dev/null | awk -v at=":$1\$" -v ours="127.0.0.1:$(port)\$" '
    /^https?:\/\// { here = ($1 ~ at); if (here) found = "taken" }
    /tcp:\/\//     { for (i = 1; i <= NF; i++) if ($i ~ /^tcp:/ && $i ~ at) found = "taken" }
    here && /proxy/ && $NF ~ ours { found = "ours" }
    END { print found ? found : "free" }'
}

# The port in the saved address, when that address is this machine's own.
public_port() {
  local rest; rest=$(value RELAY_URL); rest=${rest#"https://$(tailnet_name):"}
  case "$rest" in ''|*[!0-9]*) return 1 ;; esac
  echo "$rest"
}

ask() {
  local answer
  [ -t 0 ] || die "$1 is not set. Run this in a terminal, or put it in relay/.env."
  read -rp "$2: " answer
  [ -n "$answer" ] || die "That one is needed."
  echo "$answer"
}

up() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed."
  docker info >/dev/null 2>&1 || die "Cannot talk to Docker. Is it running?"

  local keys=(AuthKey_*.p8) id team topics secret listen
  [ -f "${keys[0]}" ] || die "Put the key from Apple in this folder first, with the name it came with (AuthKey_….p8)."
  [ "${#keys[@]}" = 1 ] || die "There is more than one AuthKey_….p8 here. Leave only the one to use."
  id=${keys[0]#AuthKey_}; id=${id%.p8}
  chmod 600 "${keys[0]}"

  team=$(value APNS_TEAM_ID); topics=$(value APNS_TOPICS); secret=$(value RELAY_SECRET); listen=$(port)
  [ -n "$team" ] || team=$(ask APNS_TEAM_ID "Team ID of the developer account")
  [ -n "$topics" ] || topics=$(ask APNS_TOPICS "Bundle IDs of the app, separated by commas")
  [ -n "$secret" ] || secret=$(head -c 32 /dev/urandom | base64 | tr -d '\n')

  # Once chosen, the address stays. It is built into the app, so moving
  # would cut off everybody who has not updated.
  local address="${1:-$(value RELAY_URL)}" name p
  if [ -z "$address" ]; then
    name=$(tailnet_name)
    [ -n "$name" ] || die "Say where it will be reached: ./relay.sh up https://relay.example.com"
    for p in $PUBLIC_PORTS; do
      [ "$(holder "$p")" = taken ] || { address="https://${name}:${p}"; break; }
    done
    [ -n "$address" ] || die "Something else has both ports Funnel could use ($PUBLIC_PORTS). See: tailscale serve status"
  fi
  address="${address%/}"

  # One made by hand keeps the permissions it was made with.
  [ ! -f .env ] || chmod 600 .env
  (umask 077; printf 'RELAY_URL=%s\nRELAY_PORT=%s\nAPNS_KEY_ID=%s\nAPNS_TEAM_ID=%s\nAPNS_TOPICS=%s\nRELAY_SECRET=%s\nRELAY_UID=%s\nRELAY_GID=%s\n' \
    "$address" "$listen" "$id" "$team" "$topics" "$secret" "$(id -u)" "$(id -g)" > .env)

  docker compose up -d --build --wait || { docker compose logs --tail 5; die "It did not start."; }
  echo "Running on this machine only, at http://127.0.0.1:${listen}"
  echo "Next: ./relay.sh public"
}

public() {
  command -v tailscale >/dev/null 2>&1 || die "Tailscale is not installed."
  local p; p=$(public_port) || die "Run ./relay.sh up first, without an address."
  [ "$(holder "$p")" != taken ] || die "Port $p belongs to something else on this machine. See: tailscale serve status"
  # The first time, Tailscale answers with a link where an admin of the
  # tailnet allows Funnel. Open it, then run this again.
  tailscale funnel --bg --https="$p" "http://127.0.0.1:$(port)"
}

private() {
  local p; p=$(public_port) || die "It is not public through Tailscale."
  [ "$(holder "$p")" = ours ] || { echo "It was not public."; return; }
  tailscale funnel --https="$p" off
}

check() {
  local base topic where sandbox made handle got bad=0; base=$(value RELAY_URL)
  [ -n "$base" ] || die "Run ./relay.sh up first."
  post() { curl -s -m 20 -H 'content-type: application/json' -d "$2" "$base/$1" -w '\n%{http_code}' || true; }

  if [ "$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$base/healthz" || true)" = 200 ]; then
    echo "ok    it answers at $base"
  else
    die "FAIL  nothing answers at $base"
  fi

  # A phone that does not exist. Apple looks at the key before the phone,
  # so being told there is no such phone means the key is good.
  local nobody; nobody=$(printf '%064d' 0)
  for topic in $(value APNS_TOPICS | tr ',' ' '); do
    for where in production sandbox; do
      sandbox=false; [ "$where" = production ] || sandbox=true
      made=$(post register "{\"token\":\"$nobody\",\"topic\":\"$topic\",\"sandbox\":$sandbox}")
      handle=$(printf '%s' "$made" | sed -n 's/.*"handle":"\([^"]*\)".*/\1/p')
      got=$(post push "{\"handle\":\"$handle\",\"box\":\"checking\",\"sealed\":\"AAAA\"}" | tail -1)
      if [ "$got" = 410 ]; then
        echo "ok    Apple accepts the key for $topic ($where)"
      else
        echo "FAIL  $topic ($where): got $got. Apple's reason: docker compose logs --tail 5"; bad=1
      fi
    done
  done

  [ "$bad" = 0 ] || die "Not ready."
  echo "Ready. In the app's Signing.xcconfig:  SHELF_PUSH_RELAY = ${base#https://}"
  echo "       In each group server's .env:    PUSH_RELAY=$base"
}

case "${1:-}" in
  up) up "${2:-}" ;;
  public) public ;;
  check) check ;;
  private) private ;;
  down) docker compose down ;;
  *) sed -n '2,8s/^# \{0,1\}//p' "$0"; exit 1 ;;
esac
