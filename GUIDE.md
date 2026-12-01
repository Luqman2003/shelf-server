# Working on shelf-server

The part every Shelf install needs: a catalog over a folder, and the
book-club backend. It ships with no way to go and *find* books, on
purpose — the same way Jellyfin ships with no media.

This is a guide for changing it, not for installing it. The README is
for installing it.

## The files

| File | Lines | What it is |
| --- | --- | --- |
| `club/server.mjs` | ~690 | the whole backend: accounts, invites, threads, comments, the pairing page |
| `club/backup.mjs` | ~150 | snapshots of `club.db`, and the retention that keeps them from eating the disk |
| `club/test.mjs` | ~400 | 60 end-to-end checks against a real server on a throwaway database |
| `club/Dockerfile` | 24 | `node:22-alpine`, two files, no dependencies |
| `drivers/contract.mjs` | ~155 | what a driver is, the shared fetch, and why drivers live here |
| `drivers/suwayomi.mjs` | ~300 | Suwayomi, over GraphQL: search, follow, download, extensions |
| `drivers/komga.mjs` | ~150 | Komga, over REST: a library server, so fewer capabilities |
| `drivers/server.mjs` | ~340 | the HTTP contract the app speaks, and the source list |
| `drivers/test.mjs` | ~400 | 32 checks against fake upstreams, plus 3 against a real server |
| `Caddyfile` | ~55 | one origin, five routes |
| `docker-compose.yml` | ~120 | caddy + opdshelf + club + drivers |
| `web/setup.html` | ~150 | the QR pairing page, filled in at request time |
| `install.sh` | ~145 | writes `.env`, starts the stack, prints the credentials once |

There is no build step and no `package.json`. SQLite is built into
Node 22, so the club is the runtime and one file — which is the point,
for something whose job is to hold other people's data on a machine in
somebody's house.

## Run the tests before and after

```bash
node club/test.mjs
node drivers/test.mjs
```

It spawns the real server against a temporary database and drives it
over HTTP, so what is tested is what a phone would get: status codes,
tokens, and the refusals. No mocks. Sixty checks, about four seconds.

`drivers/test.mjs` runs the real service against a **fake Suwayomi**
and a **fake Komga**, which is what makes it runnable with no manga
server and no network. Give it a real one and it also checks the
things a fake cannot prove:

```bash
SUWAYOMI_URL=http://127.0.0.1:4567 node drivers/test.mjs
```

**If you change a route, add a check.** The suite is the only reason
anyone can touch this file confidently, and it is cheap to extend —
each check is three lines.

## Start here: the safe changes

### Copy the app shows

Everything the pairing page says is in `web/setup.html`, which is
mounted read-only into the container. Editing it is an edit, not a
rebuild — change the file and reload the page.

### Backup schedule and retention

`BACKUP_INTERVAL_HOURS`, `BACKUP_KEEP` and `BACKUP_DIR` in `.env`.
Defaults are daily, fourteen, and `data/backups`.

### What the catalog serves

`ALLOWED_EXTENSIONS` in `.env`, read by OPDShelf. `epub,cbz` by
default; CBZ is there so a comic archive dropped into `data/books`
shows up like anything else.

## How a request gets in

One origin, four routes, and the app depends on that being one origin:
it resolves credentials and cover authentication by origin, so
splitting them across ports would mean several sources, several
passwords, and covers that silently fail to load.

```
:80  /discover/*  → discover:3001   shelf-novels, if installed
     /club/*      → club:3002
     /setup*      → club:3002       behind the host credential
     /*           → opdshelf:3000
```

`/discover` stays routed whether or not shelf-novels is installed.
With nothing there Caddy answers 502, and the app treats anything but
200 on `/discover/healthz` as "this catalog serves books but cannot go
and find new ones" — a state it has a screen for.

**Do not put a `log` block inside `handle_path`.** It is not an ordered
handler there, and Caddy refuses the whole config rather than ignoring
it. This cost a crash loop once. There is no access log by design:
every request here is a member opening a chapter, and a timestamped
line per request is a reading diary kept on someone else's machine.

## The club's shape

### Two kinds of caller

```js
isHost(req)   // Basic auth, the same credential that fronts the catalog
member(req)   // Bearer token, looked up by hash
```

The host credential authorises exactly two things: creating a club and
reading the pairing page. Members never see it. Everything else is a
member token, and tokens are stored hashed, so a dump of `club.db`
lets nobody speak as anyone.

### A member is a person *in one club*

Someone who joins two clubs is two rows with no link between them. The
display name they chose is the only thing this server knows about them,
and nothing assembles an identity across clubs. **That is the whole
privacy model, and it only holds if there is never an account table
above this.** Think hard before adding one.

### What a club is for

The source ref — `plugin:path`, stamped into every EPUB the pipeline
builds. Two people holding `lightnovelto:/novel/classroom-of-the-elite`
hold the same words, so a comment on a passage means the same thing to
both. Two people holding the same *title* from different sources do
not, which is the case this is careful about.

A thread stores its anchor as JSON and never interprets it. What makes
a passage findable is a question about the book, and the book is on the
member's own device.

### Permissions, as they stand

| Action | Who |
| --- | --- |
| Create a club | the host credential |
| Mint an invite | the owner |
| Join | anyone with a code (rate limited) |
| Leave | yourself — the owner only when last out |
| Remove a member | the owner |
| Edit or delete a comment | its author, nobody else |

An owner who could rewrite anyone's comment would be a moderator,
which is a different thing from whoever happens to run the server.
Keep it that way unless somebody asks for the other thing.

## Backups: the one thing that cannot be re-fetched

A book can be re-downloaded from its source. A conversation about
chapter forty cannot.

`backup.mjs` uses **`VACUUM INTO`, not a file copy**, and the
distinction is the whole point. In WAL mode recent commits live in
`club.db-wal`, not in `club.db`, so copying the one file gives you a
database missing everything since the last checkpoint — which on a
quiet server can be all of it. This was nearly learned the hard way
during the repo split, when a 4 KB `club.db` sat beside a 469 KB WAL.

Every snapshot is opened and integrity-checked after writing and
deleted if it does not come back as a database, because a backup
nobody has ever read is a guess.

One is taken at startup **unless there is already a recent one**.
Without that check a restarting container writes a backup per boot and
`BACKUP_KEEP` restarts push out every real one.

Restoring is in the README. The step people skip is removing the stale
`-wal` and `-shm`, which is how a restore becomes a corruption.

## The drivers: one contract, however many servers

OPDS says what a server *has*. It has no words for searching inside a
source's own extensions, following a series, remembering the page you
reached, or installing an extension — those are verbs, and OPDS
describes nouns. So those live here, behind one HTTP contract, and the
app speaks only that.

This is the shape Jellyfin uses: the providers live in the server and
the clients stay thin. Tachiyomi puts extensions in the app only
because it has no server to put them in, and Suwayomi exists precisely
because somebody moved them onto one.

**A driver is one file and one line.** `drivers/<name>.mjs` exporting
the object `contract.mjs` describes, and its name in the `DRIVERS`
array at the top of `server.mjs`. Nothing else changes — not the
contract, not the app, not the catalog.

**What a driver omits is not offered.** `capabilities()` is the whole
mechanism: Komga has no extensions and nothing to follow, so it claims
neither, the HTTP layer answers 501 for those routes, and the app
draws neither button. Capabilities are discovered, never assumed —
which is why adding Komga needed no app change at all.

**Credentials for the driven servers live in `data/drivers.json`**,
written `0600`. That is a real downgrade from the phone's keychain and
the honest cost of this design; the app asks before handing a source
over, and that file is never logged and never returned by any route.

**This server has to be able to reach the servers it drives.** A
catalog on somebody else's network stays on the app's generic OPDS
path, which is untouched and still works.

## Things that will bite

- **`node:sqlite` is experimental.** It prints a warning on every start.
  The test harness filters it; don't be alarmed by it in logs.
- **The database is one file with foreign keys on.** `PRAGMA
  foreign_keys = ON` is set at open. Deleting a club cascades to its
  members, invites and threads — which is intended, and why the last
  member out takes the club with them.
- **`.env` is gitignored and holds the only copy of the password.**
  `install.sh` prints it once. There is no recovery path, by design.
- **Never build the public repo from the directory.** Use `git
  ls-files` — `.env` and large EPUBs are gitignored on disk and must
  not travel.
- **`/healthz` is the only open route.** Everything else, pairing page
  included, needs credentials.

## Where things live

```
Caddyfile          one origin, four routes
docker-compose.yml caddy · opdshelf · club, on a network named `shelf`
install.sh         first run; idempotent
club/server.mjs    routes top to bottom, in the order a client meets them
club/backup.mjs    snapshot, verify, prune
club/test.mjs      60 checks; run it
web/setup.html     pairing page; tokens filled in at request time
data/books/        what OPDShelf serves — shared with shelf-novels
data/club.db       the club; backups beside it in data/backups
```
