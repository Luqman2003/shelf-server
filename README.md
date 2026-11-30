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

On the same network as the server, a LAN address is enough. To read
anywhere else you need a way in, and it has to be HTTPS: iOS refuses
plain HTTP to anything that looks like a public hostname, which
includes a MagicDNS name. [Remote access](#remote-access) covers the
Tailscale setup this was built against.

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

## Volumes that arrive as one chapter

Sources disagree about what a "chapter" is. Most list one per chapter,
and the EPUB that comes back is laid out the way you would expect. Some
list one per *volume*, and that book arrives as a handful of 450 KB
spine files with one table-of-contents entry each — the real chapters
sitting inside as `<h2>` headings with no ids, so nothing can link to
them. Classroom of the Elite is one of these: 68 entries for a series
with over a thousand chapters.

After every follow and every sync, `chapterize.mjs` cuts those
resources at their heading boundaries into one resource per chapter and
rewrites the manifest, spine, navigation document and NCX to match.
Nothing is discarded — text before the first heading stays with the
first section — and books that are already per-chapter are left alone.

```
Vol. 01: Light Novel Volume 1          V1 Chapter 1 - Prologue : The Structure…
Vol. 02: Light Novel Volume 2    ->    V1 Chapter 2: Welcome to the School Life…
Vol. 03: Light Novel Volume 3          V1 Chapter 3: The Students of D Class
```

Splitting into separate **resources** rather than adding `#fragment`
anchors is deliberate. Positions in a Readium publication are grouped
by spine resource, which is what lets the app name the chapter you are
scrubbing to. Fragments inside one file would all share that file's
position range, and every chapter in a volume would report the same
name.

Two knobs, both in `.env`. A resource is cut up only if it is at least
`CHAPTERIZE_MIN_BYTES` **and** has at least `CHAPTERIZE_MIN_SECTIONS`
headings. The heading count is the real test — a source that publishes
per chapter gives one heading per file — and the size is a guard
against cutting a single long chapter at its scene breaks. Run it by
hand over a folder or one book:

```bash
docker compose exec discover node chapterize.mjs /data/books
```

It is safe to re-run: a rewritten book is marked and skipped.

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

## Book clubs

A club is a group of people reading the same book and talking about
passages in it. The books do not move: every member keeps their own
copy on their own server, and the club holds only what is inherently
shared — who is in it, which edition it reads, and the comments.

What makes that possible is the source ref stamped into every EPUB.
Two people holding `cotereader:/novel/cote` hold the same words, so a
comment on a passage means the same thing to both of them. Two people
holding the same *title* from different sources do not. When you join,
the club tells you its ref; if your library does not have it, you fetch
it yourself from your own server. No book is ever transferred between
members, which keeps this a tool that points at sources rather than one
that redistributes them.

```
POST /club/clubs                 host credential  -> club + owner token
POST /club/clubs/<id>/invites    owner            -> a one-time code
POST /club/join    {code, displayName}            -> member token + ref
GET  /club/me                    member
GET  /club/clubs/<id>            member           -> roster
```

It runs as its own service. The shim spawns scrapers and writes
`library.txt`, and the people connecting to a club are not the person
who owns the box, so a mistake in club auth should not be able to reach
that. Invite codes and member tokens are stored hashed; storage is one
SQLite file, built into Node, no dependencies.

**A profile is per club.** Someone who joins two clubs is two
unconnected rows, and the name they chose here is all this server
knows. That hides you from other members. It does not hide you from the
host: you are connecting to their machine, so they can see your network
address and, from the timing of requests, when you are reading. The app
should say so plainly when you join, and a club you join from someone
you do not know is a reasonable place to use a VPN.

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
