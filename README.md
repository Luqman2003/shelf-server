# Shelf Server

The server side of [Shelf](https://github.com/Luqman2003/Shelf), an iOS
eReader for light novels. Run it on a machine you own; the app points at
it.

```bash
git clone https://github.com/Luqman2003/shelf-server
cd shelf-server
./install.sh
```

That writes `.env` with a generated password, builds, starts, and prints
a URL and a QR code. Point your iPhone's Camera at the code and the app
has the catalog. There is nothing else to install and nothing to
schedule.

## What it is

```
caddy      one front door on one port
opdshelf   turns a folder of EPUBs into an OPDS 1.2 catalog
discover   searches ~374 LNReader sources and fills that folder
```

`discover` also pulls new chapters on a timer, so a novel you add stays
current on its own.

Caddy is there so the app sees **one origin** — `/` is the catalog,
`/discover` is the shim. That matters more than it looks: the app
resolves credentials and cover authentication by origin, so splitting
them across two ports would mean two sources, two passwords, and covers
that silently fail to load.

## Requirements

Docker and Compose. That is the whole list — Node, the LNReader CLI and
everything else live inside the images.

## Configuration

`install.sh` writes `.env` for you. The one value worth understanding:

```
BASE_URL=http://192.168.1.50:3000
```

This is the address **the phone** will use, and it ends up in every link
the catalog advertises. Get it wrong and you have a catalog that browses
but will not download — the single most common way to break this. The
installer guesses it from Tailscale, then from the LAN address; pass it
explicitly if the guess is wrong:

```bash
./install.sh https://box.tailnet-1234.ts.net
```

Other values are documented in `.env.example`.

## Adding novels

Use the Discover tab in the app. It writes `library.txt` through the
shim, and `sync.sh` keeps everything in it up to date.

You can also edit `library.txt` by hand, one novel per line as
`plugin:path`. Find the plugin and path with:

```bash
docker compose exec discover lnreader search "mushoku tensei" --lang English
```

## The discover API

Six endpoints, under `/discover`. Anything that implements them is a
valid Shelf backend — the app has no idea LNReader exists.

```
GET  /healthz
GET  /plugins?lang=English
POST /search   {q, lang?, plugins?[], all?, limit?}  -> {jobId}
GET  /search/<jobId>                                  -> results, filling in
POST /follow   {ref}                                  -> {jobId}
GET  /jobs/<jobId>
GET  /library
GET  /setup                                           -> the pairing page
```

**Search is a job, not a request.** A search across every English source
is 221 plugins and about three minutes, with roughly a quarter of them
erroring on any given query — Cloudflare, dead sites, changed markup.
`POST /search` returns a job id and results accumulate as each source
answers. The shortlist in `sources.txt` is the fast path: six sources,
about five seconds, and what the app asks for unless you want
everything.

**Results are ranked.** "mushoku tensei" matches 21 sources, but most of
what comes back is fan fiction. Scoring on how much of the *title* the
query accounts for sinks spin-offs below the real series.

**A partial download is a success.** `lnreader` exits non-zero if any
chapter failed, even after building the EPUB. A follow job reports
`state: "done"` with `partial: true` and the warning, because the book
is on the shelf and the missing chapters arrive on the next sync.

## Authentication

Basic auth, one set of credentials for the catalog, the admin panel and
the shim, so the app holds one secret. `/healthz` is open; everything
else, including the pairing page, is not.

The shim binds to the Docker network only and is reachable solely
through Caddy. It writes `library.txt` and spawns scrapers, so it should
not be exposed directly.

## Remote access

A LAN address works as-is. For access from outside, the simplest option
is [Tailscale](https://tailscale.com): enable HTTPS certificates in the
admin console, then

```bash
sudo tailscale serve --bg --https=443 http://127.0.0.1:3000
```

and set `BASE_URL` to the resulting `https://` name. iOS App Transport
Security refuses plain HTTP to a public-looking hostname, and a
MagicDNS name counts as one, so HTTPS is not optional once you leave
the LAN.

## Running it without Docker

The compose stack is the supported path. `sync.sh` still works standalone
if you would rather drive the pipeline yourself — it needs Node 22+ and
reads an optional `env.sh` beside it for PATH and cache locations — but
you are then responsible for scheduling it and for running the catalog.

## A note on content

The catalog ships empty. LNReader plugins reach fan translations, which
are unauthorised derivative works: fine for a private server, and a
different matter the moment you distribute to other people. Officially
published light novels are generally sold with Adobe DRM, which Readium
cannot open.

## Licence

MIT. See [LICENSE](LICENSE).

That covers this code. It says nothing about what you point it at — the
sources reached through LNReader plugins are somebody else's work, and
the note above applies.
