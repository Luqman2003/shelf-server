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
  local ip="" name="" served=""

  if command -v tailscale >/dev/null 2>&1; then
    # Already published over HTTPS? Then that is the answer, and it is
    # a better one than anything guessed: `tailscale serve` terminates
    # TLS and proxies to a local port, so if it is already pointed at
    # ours, that URL is exactly the origin the phone will use.
    #
    # Worth looking before guessing, because the guess below can only
    # produce plain HTTP, and BASE_URL is what the catalog writes into
    # every download, cover and page link. Get it wrong and the app
    # talks to one origin while being handed links on another: it
    # resolves credentials by origin, so covers and page streams come
    # back 401 with nothing else looking broken.
    served=$(tailscale serve status 2>/dev/null | awk -v p=":${port}$" '
      /^https:\/\// { host = $1; next }
      host != "" && /proxy[[:space:]]+http/ {
        for (i = 1; i <= NF; i++) if ($i ~ /^http:\/\//) {
          if ($i ~ p) { print host; exit }
        }
      }')
    [ -n "$served" ] && { echo "$served"; return; }

    # The MagicDNS name is nicer than the IP and is what HTTPS needs
    # later. Reading it out of the JSON by hand is unreliable — DNSName
    # appears once per peer — so prefer jq, then fall back to asking
    # for just this machine, which prints one line and no peers.
    if command -v jq >/dev/null 2>&1; then
      name=$(tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' | sed 's/\.$//')
    fi
    if [ -z "$name" ]; then
      name=$(tailscale status --self --peers=false --json 2>/dev/null |
               tr ',' '\n' | awk -F'"' '/"DNSName"/ {print $4; exit}' | sed 's/\.$//')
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
  elif [ -z "${1:-}" ] && printf '%s' "$origin" | grep -qE '^http://([0-9]{1,3}\.){3}[0-9]{1,3}(:|$)'; then
    # A bare IP over plain HTTP is the weakest guess this can make, and
    # it is the one that fails in a way nobody connects to this moment:
    # BASE_URL goes into every download, cover and page link, the app
    # resolves credentials by origin, and iOS will not load plain HTTP
    # anyway. Said now rather than discovered later as "covers do not
    # appear".
    warn "Only found an IP address: ${origin}"
    warn ""
    warn "That will serve, but the app needs HTTPS and one origin. If you"
    warn "reach this box by another name — a Tailscale MagicDNS name, a"
    warn "reverse proxy, a domain — re-run with it:"
    warn "    ./install.sh https://<that-name>"
    warn ""
    warn "You can also change BASE_URL in .env later and re-run this."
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

# --- is one of these already running here? -----------------------------
#
# A second copy of this stack on one host does NOT come up beside the
# first, whatever the absence of `container_name` suggests. What a
# service answers to on the shared network is its *service* name —
# `opdshelf`, `club` — and the network is deliberately named
# rather than project-prefixed, because add-ons have to be able to write
# it down. So two copies both answer to `opdshelf`, Docker's DNS hands
# out whichever it feels like, and the two have different generated
# passwords and different data directories.
#
# What that looks like from the outside is a catalog that rejects the
# right password about half the time and a club that intermittently
# cannot find your membership. It took a while to work out from the
# symptom, so this refuses rather than letting anyone else do that.
#
# Add-ons joining this network from their own projects are the normal
# case and are not the problem; only another project claiming one of
# OUR service names is.
network="${SHELF_NETWORK:-shelf}"
project="${COMPOSE_PROJECT_NAME:-$(basename "$PWD" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')}"

if docker network inspect "$network" >/dev/null 2>&1; then
  clash=$(docker ps -a --filter "network=${network}" \
            --format '{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}}' |
          awk -F/ -v me="$project" \
            '$1 != "" && $1 != me && ($2 == "caddy" || $2 == "opdshelf" || $2 == "club")' |
          sort -u)
  if [ -n "$clash" ]; then
    warn "Another Shelf server is already on the '${network}' network:"
    printf '%s\n' "$clash" | sed 's|^|    |' >&2
    warn ""
    warn "Two of these cannot share a network: both answer to the same"
    warn "service names, so the catalog and the club would each get"
    warn "whichever copy Docker picked, with different passwords and"
    warn "different books."
    warn ""
    warn "Use the one you have, or take it down first:"
    warn "    cd <that directory> && ${COMPOSE[*]} down"
    die "Not starting a second copy."
  fi
fi

# Nothing else may own the port either. Without this the readiness check
# below passes against somebody ELSE's catalog on the same port and the
# installer cheerfully prints a password that opens nothing.
#
# Skipped when this project already has containers, because then the
# thing answering is this stack and re-running is supposed to be a
# no-op. Re-running is the normal way to pick up a changed .env.
if [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=${project}" 2>/dev/null)" ] &&
   curl -fsS -o /dev/null "http://127.0.0.1:${OPDS_PORT:-3000}/healthz" 2>/dev/null; then
  die "Something is already serving a Shelf catalog on port ${OPDS_PORT:-3000}. Stop it, or set OPDS_PORT in .env to a free port."
fi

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
printf '  That is the admin login. To let someone else in with their own,\n'
printf '  open Settings -> this source -> Accounts in the app, add them,\n'
printf '  and have them scan the code it shows. Or they can ask from\n'
printf '  their own phone (Add a source -> Ask for one) and you let\n'
printf '  them in from the same screen.\n'
printf '\n'
printf '  This is the core: a catalog over data/books, and the club. To\n'
printf '  go and FIND books, install a fetcher beside it:\n\n'
printf '      light novels   https://github.com/Luqman2003/shelf-novels\n'
printf '      manga          https://github.com/Suwayomi/Suwayomi-Server\n'
printf '\n'
printf '  shelf-novels also brings a QR pairing page, so you only type\n'
printf '  the password once.\n'
printf '\n'
