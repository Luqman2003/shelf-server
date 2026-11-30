#!/usr/bin/env bash
# Shelf — set up the server side.
#
#   ./install.sh                 guess the LAN address
#   ./install.sh https://box.tailnet-1234.ts.net
#
# Idempotent: re-running keeps your existing .env and password.

set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# --- requirements ------------------------------------------------------

command -v docker >/dev/null 2>&1 || die \
  "Docker is not installed. See https://docs.docker.com/engine/install/"

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  die "Docker Compose is not available. Install the compose plugin."
fi

docker info >/dev/null 2>&1 || die \
  "Cannot talk to the Docker daemon. Is it running, and are you in the docker group?"

# --- where the phone will reach this -----------------------------------

# The port has to be known before the origin is guessed, or the address
# written into .env carries the wrong one — and a BASE_URL with the wrong
# port is worse than none: the catalog browses, then hands the app
# download links pointing at whatever else is on :3000.
read_port() {
  local file
  if [ -f .env ]; then file=.env; else file=.env.example; fi
  awk -F= '/^OPDS_PORT=/{print $2; exit}' "$file" 2>/dev/null
}

guess_origin() {
  local port="${1:-3000}"
  local ip="" name=""

  # Tailscale first: that address works from anywhere, which a LAN
  # address does not.
  if command -v tailscale >/dev/null 2>&1; then
    # The MagicDNS name is nicer than the IP and is what HTTPS needs
    # later. Reading it out of the JSON by hand is unreliable — DNSName
    # appears once per peer — so use jq when it is there and fall back
    # to the address when it is not.
    if command -v jq >/dev/null 2>&1; then
      name=$(tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' | sed 's/\.$//')
    fi
    [ -n "$name" ] && { echo "http://${name}:${port}"; return; }
    ip=$(tailscale ip -4 2>/dev/null | awk 'NR==1{print; exit}')
  fi

  [ -n "$ip" ] || ip=$(hostname -I 2>/dev/null | awk '{print $1}')
  [ -n "$ip" ] || ip=$(ipconfig getifaddr en0 2>/dev/null || true)
  [ -n "$ip" ] && echo "http://${ip}:${port}"
}

# --- .env --------------------------------------------------------------

if [ -f .env ]; then
  say "Using the existing .env (delete it to start over)."
  # shellcheck disable=SC1091
  . ./.env
else
  # Read a fixed number of bytes and filter them, rather than letting
  # `head` close the pipe on an endless stream. Under `set -o pipefail`
  # that early close is a SIGPIPE, and SIGPIPE here is fatal — the
  # installer died before printing anything, on the first run, which is
  # the only run that matters.
  password=$(head -c 256 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-24)
  port=$(read_port); port=${port:-3000}
  origin="${1:-$(guess_origin "$port" || true)}"

  if [ -z "$origin" ]; then
    warn "Could not work out this machine's address."
    warn "Re-run as: ./install.sh http://<address>:3000"
    warn "Continuing with BASE_URL blank — the catalog will browse but"
    warn "downloads will fail from anything except this machine."
  fi

  sed -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=${password}|" \
      -e "s|^BASE_URL=.*|BASE_URL=${origin}|" \
      .env.example > .env
  chmod 600 .env
  say "Wrote .env with a generated password."
  # shellcheck disable=SC1091
  . ./.env
fi

# data/ is shared: the catalog reads books from it, the club keeps its
# database in it, and an add-on like shelf-novels writes EPUBs into it.
mkdir -p data/books

# --- up ----------------------------------------------------------------

say "Building and starting…"
"${COMPOSE[@]}" up -d --build

printf '\n'
say "Waiting for the catalog…"
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "http://127.0.0.1:${OPDS_PORT:-3000}/healthz" 2>/dev/null; then
    ok=1; break
  fi
  sleep 2
done

printf '\n'
if [ "${ok:-}" != 1 ]; then
  warn "The catalog did not answer in two minutes."
  warn "Look at: ${COMPOSE[*]} logs"
  exit 1
fi

say "Shelf is running."
printf '\n'
printf '  Catalog    %s\n' "${BASE_URL:-http://127.0.0.1:${OPDS_PORT:-3000}}"
printf '  Username   %s\n' "${ADMIN_USERNAME:-shelf}"
printf '  Password   %s\n' "${ADMIN_PASSWORD}"
printf '\n'
printf '  Pair a phone by opening this page and pointing the Camera at\n'
printf '  the code (it asks for the username and password above):\n\n'
printf '      %s/setup\n' "${BASE_URL:-http://127.0.0.1:${OPDS_PORT:-3000}}"
printf '\n'
printf '  Or add it by hand: Settings -> Add a source, with the three\n'
printf '  values above.\n'
printf '\n'
printf '  This is the core: a catalog over data/books, and the club. To\n'
printf '  go and FIND books, install a fetcher beside it:\n\n'
printf '      light novels   https://github.com/Luqman2003/shelf-novels\n'
printf '      manga          https://github.com/Suwayomi/Suwayomi-Server\n'
printf '\n'
printf '  shelf-novels also brings a QR pairing page, so you only type\n'
printf '  the password once.\n'
printf '\n'
