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

# Ubuntu inside Windows. Docker and the home network belong to Windows, so
# several answers below are different there.
on_windows() { grep -qi microsoft /proc/version 2>/dev/null; }

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    # The group database is SQLite, which is not safe on a Windows folder
    # shared into a container, and new books there go unnoticed.
    die "On Windows, run this in Ubuntu instead of Git Bash.
See https://luqman2003.github.io/shelf-server/setup" ;;
esac

docker_help() {
  if on_windows; then
    die "Ubuntu can't reach Docker yet. Open Docker Desktop and wait until it says it is running.
Then in its Settings, open Resources, WSL integration, turn on Ubuntu, and run this again."
  elif [ "$(uname -s)" = Linux ]; then
    die "Can't reach Docker. If it isn't running, start it:  sudo systemctl enable --now docker
If it is, let your user use it, then restart the computer:  sudo usermod -aG docker \$USER"
  fi
  die "Docker isn't running. Open Docker Desktop, wait until it says it is running, then run this again."
}

if ! command -v docker >/dev/null 2>&1; then
  if on_windows; then docker_help; fi
  die "Docker isn't installed yet. Get it from https://docs.docker.com/get-docker/ and run this again."
fi

# Before Compose: without WSL integration, Docker Desktop leaves a `docker`
# in Ubuntu that fails at everything, and the missing plugin would get the
# blame.
docker info >/dev/null 2>&1 || docker_help

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  die "Docker Compose is not available. Install the compose plugin."
fi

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

# The address on the home network, from Windows. Ubuntu's own is on a
# private network inside the PC, which no phone can reach.
windows_ip() {
  local ps
  ps=$(command -v powershell.exe || echo /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)
  # Closed stdin: powershell.exe would swallow whatever was pasted next.
  "$ps" -NoProfile -Command '(Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq "Up" } | Select-Object -First 1).IPv4Address.IPAddress' \
    </dev/null 2>/dev/null | tr -d '\r' | grep -Eo '^([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1
}

# Whether this computer still has the address. Ubuntu on Windows can't see
# the PC's own, so there it is compared with what Windows says.
has_ip() {
  if on_windows; then
    # No answer from Windows is no reason to raise an alarm.
    local ip; ip=$(windows_ip || true)
    [ -z "$ip" ] || [ "$ip" = "$1" ]
  else
    { ip -4 addr 2>/dev/null || ifconfig 2>/dev/null; } | grep -E "inet ${1//./\\.}([^0-9]|\$)" >/dev/null
  fi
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

  # A Mac answers to its own name on the home network. The router can hand
  # it a new IP address any day, and BASE_URL would then be wrong with
  # nothing to show why; the name stays.
  if [ -z "$ip" ] && [ "$(uname)" = Darwin ]; then
    name=$(scutil --get LocalHostName 2>/dev/null || true)
    [ -n "$name" ] && { echo "http://${name}.local:${port}"; return; }
  fi

  if [ -z "$ip" ] && on_windows; then
    # Nothing rather than a wrong answer: the caller asks for one instead.
    ip=$(windows_ip || true)
    [ -n "$ip" ] && echo "http://${ip}:${port}"
    return
  fi

  # Linux has the same kind of name when Avahi runs, as it does on most
  # desktops.
  if [ -z "$ip" ] && pidof avahi-daemon >/dev/null 2>&1; then
    name=$(uname -n); name=${name%%.*}
    [ -n "$name" ] && [ "$name" != localhost ] && { echo "http://${name}.local:${port}"; return; }
  fi

  # The address that faces the router. `hostname -I` lists Docker's own
  # networks too, in no promised order.
  [ -n "$ip" ] || ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
  [ -n "$ip" ] || ip=$(hostname -I 2>/dev/null | awk '{print $1}')
  [ -n "$ip" ] || ip=$(ipconfig getifaddr en0 2>/dev/null || true)
  [ -n "$ip" ] && echo "http://${ip}:${port}"
}

# --- .env --------------------------------------------------------------

if [ -f .env ]; then
  say "Using the existing .env (delete it to start over)."
  # Moving from home Wi-Fi to an HTTPS address is the one setting nearly
  # everybody changes later, and .env is a hidden file.
  if [ -n "${1:-}" ]; then
    sed "s|^BASE_URL=.*|BASE_URL=${1%/}|" .env > .env.new && cat .env.new > .env && rm .env.new
    say "Changed the address to ${1%/}"
  fi
  # shellcheck disable=SC1091
  . ./.env
  # A router can give this computer a new address, and phones then cannot
  # find it. Said, not changed: the address may have been chosen by hand.
  if [ -z "${1:-}" ] && printf '%s' "${BASE_URL:-}" | grep -qE '^http://(192\.168|10|172\.(1[6-9]|2[0-9]|3[01]))\.'; then
    saved=${BASE_URL#http://}; saved=${saved%%[:/]*}
    now=$(guess_origin "${OPDS_PORT:-3000}" || true)
    if [ -n "$now" ] && ! has_ip "$saved"; then
      warn "This computer's address looks different now. If your phone can't find it, run:"
      warn "    ./install.sh ${now}"
      warn "Then change the address in Shelf too."
    fi
  fi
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
    # Fine at home, where iOS allows plain HTTP. Away from home it needs
    # an HTTPS address, and the router may give this machine a new IP.
    say "Your iPhone can reach this server on your home Wi-Fi, at ${origin}"
    say "To read away from home too, see https://luqman2003.github.io/shelf-server/setup#away"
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

say "Starting Shelf Server. The first time takes a few minutes…"
"${COMPOSE[@]}" up -d --build

printf '\n'
say "Almost there…"
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "http://127.0.0.1:${OPDS_PORT:-3000}/healthz" 2>/dev/null; then
    ok=1; break
  fi
  sleep 2
done

printf '\n'
if [ "${ok:-}" != 1 ]; then
  warn "Shelf Server did not start in two minutes."
  warn "Look at: ${COMPOSE[*]} logs"
  exit 1
fi

origin="${BASE_URL:-http://127.0.0.1:${OPDS_PORT:-3000}}"
say "Shelf Server is running."
printf '\n'
printf '  1. Open this page in a browser on this computer:\n\n'
printf '         %s/setup\n\n' "$origin"
printf '  2. Sign in with:\n\n'
printf '         Username   %s\n' "${ADMIN_USERNAME:-shelf}"
printf '         Password   %s\n\n' "${ADMIN_PASSWORD}"
printf "  3. Point your iPhone's Camera at the code on that page.\n"
printf '\n'
printf '  Keep the password. It is your admin login.\n'
printf '\n'
printf '  To add books, put EPUB files in this folder:\n\n'
printf '         %s/data/books\n' "$PWD"
if on_windows; then
  printf '\n  To open it in Windows, paste this:\n\n'
  printf '         cd "%s/data/books" && explorer.exe .\n' "$PWD"
fi
printf '\n'
