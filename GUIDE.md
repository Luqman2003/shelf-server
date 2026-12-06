# Working on shelf-server

The part every Shelf install needs: a catalog over a folder, and the
book-club backend. It ships with no way to go and *find* books, on
purpose — the same way Jellyfin ships with no media.

This is a guide for changing it, not for installing it. The README is
for installing it.

## The files

| File | Lines | What it is |
| --- | --- | --- |
| `club/server.mjs` | ~2155 | the whole backend: groups, their books, readers' progress, ratings and reviews, invites, comments with replies, likes, photos, videos and GIFs, reports, activity, profile backups, the pairing page, the login check |
| `club/accounts.mjs` | ~340 | one login per person: hashing, the allowlist for non-admins, lockout, asking to join |
| `club/backup.mjs` | ~195 | snapshots of `club.db`, the retention that keeps them from eating the disk, and the mirror of comment photos and videos |
| `club/test.mjs` | ~1385 | 300 end-to-end checks against a real server on a throwaway database, with a stand-in Giphy |
| `club/Dockerfile` | 24 | `node:22-alpine`, three files, no dependencies |
| `Caddyfile` | ~100 | one origin, six routes, one login check |
| `docker-compose.yml` | ~130 | caddy + opdshelf + club |
| `web/setup.html` | ~150 | the QR pairing page, filled in at request time |
| `install.sh` | ~240 | writes `.env`, starts the stack, prints the credentials once |

There is no build step and no `package.json`. SQLite is built into
Node 22, so the club is the runtime and one file — which is the point,
for something whose job is to hold other people's data on a machine in
somebody's house.

## Run the tests before and after

```bash
node club/test.mjs
```

It spawns the real server against a temporary database and drives it
over HTTP, so what is tested is what a phone would get: status codes,
tokens, and the refusals. No mocks, except a stand-in for Giphy. Three
hundred checks, a few seconds.

GitHub Actions runs the same command on Node 22 for every pull request
and every push to `main` (`.github/workflows/test.yml`), so a red check
on a PR means this suite failed.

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

One origin, and the app depends on that being one origin:
it resolves credentials and cover authentication by origin, so
splitting them across ports would mean several sources, several
passwords, and covers that silently fail to load.

```
:80  /discover/*  → discover:3001   shelf-novels, if installed   signed in
     /manga/*     → manga:3002      shelf-manga, if installed    signed in
     /club/*      → club:3002       checks its own tokens
     /setup*      → club:3002       checks its own logins
     /healthz     → opdshelf:3000   open
     /*           → opdshelf:3000   signed in; non-admins get the feed only
```

### Who is signing in

Each person has their own login: the admin's from `.env`, plus the
accounts the admin makes in the app (Settings → the source → Accounts).
OPDShelf and the fetchers only know the admin credential, so Caddy's
`forward_auth` asks the club's login check on port 3005 first. On yes
it replaces the person's `Authorization` header with the admin's
(`copy_headers X-Shelf-Upstream>Authorization`) and proxies as before.

- Port 3005 is reachable only on the Docker network. Its answer carries
  the admin credential, and `/club/*` is public to invite holders, so
  it is deliberately not a route under `/club`.
- `scope=catalog` keeps non-admins to the feed and what it links to
  (`/opds`, `/download/`, `/cover/`, `/page/` …). OPDShelf's `/admin`,
  `/api/*` and `/kosync` would act with the admin's rights, so they 403.
- A good login is remembered for ten minutes by the hash of its header;
  any account change forgets everything. Ten *distinct* wrong
  credentials from one address in ten minutes locks that address out.
- Accounts are not linked to clubs. Anyone signed in can start a club;
  removing an account does not remove that person from clubs.
- With the club down nothing can sign in, so the whole server is down.

### Asking to join

Someone without a login can ask for one from the app (Add a source →
Ask for one). The phone makes up a password and sends it with a name to
`POST /club/access`, which is open, and gets back an id. Only the
password's hash is kept. The admin sees the request in Accounts and
approves (`POST /club/accounts/requests/:id/approve`) or denies it
(`DELETE …/:id`). Approval moves the stored hash into `account`, so no
password is ever stored readable or sent back. The phone polls
`GET /club/access/:id` and turns into an ordinary source on `approved`.

At most 20 requests wait at once, and a pending one expires after a
week. There is no per-address limit, because behind `tailscale serve`
and Caddy everyone arrives from the same address.

`/discover` stays routed whether or not shelf-novels is installed.
With nothing there Caddy answers 502, and the app treats anything but
200 on `/discover/healthz` as "this catalog serves books but cannot go
and find new ones" — a state it has a screen for.

**Do not put a `log` block inside `handle_path`.** It is not an ordered
handler there, and Caddy refuses the whole config rather than ignoring
it. This cost a crash loop once. There is no access log by design:
every request here is a member opening a chapter, and a timestamped
line per request is a reading diary kept on someone else's machine.

## "I want to add a route"

Routes are plain `if` blocks in `route()` in `club/server.mjs`, top to
bottom in the order a phone meets them. Copy the nearest one. The
rating route is a good template, because it has every usual step:

```js
const ratingMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)\/rating$/);
if (req.method === "PUT" && ratingMatch) {
  const me = member(req);                                   // 1. who is asking
  if (!me) return fail(res, 401, "member token required");
  const book = bookRow(ratingMatch[1]);                     // 2. does it exist, in *their* group
  if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
  const body = await readJSON(req);                         // 3. read and check the input
  ...
  return send(res, 200, { rating });                        // 4. answer
}
```

Step 2 is the one that matters: always check the thing belongs to the
caller's group, or a member of one group can reach into another.

Then add checks to `club/test.mjs` for the success and each refusal,
and run it. Then add the call to the app in `Shelf/Clubs/ClubClient.swift`.

## "I want to store something new"

Tables are made with `CREATE TABLE IF NOT EXISTS` near the top of
`server.mjs`. A **new column on an existing table** goes through
`addColumn`, so a database that already exists gets it on the next
start without a migration step:

```js
addColumn("reader", "rating", "REAL");   // null until set
```

Give it a default (`INTEGER NOT NULL DEFAULT 0`) or let it be null;
existing rows need a value either way. Never rename or drop a column:
older app builds may still send or expect it.

## Group books, progress and ratings

A group holds **books** (`book`), and each member reading one is a
**reader** row (`reader`: progress 0–1, and rating). `groupFor(me)`
builds everything the group screen shows in one answer, and
`bookFor(book, me)` builds one book, including each reader's
`progress`, `rating` and `isYou`.

| Route | Who | Does |
| --- | --- | --- |
| `GET /clubs/:id` | a member | the whole group, its books and readers |
| `POST /clubs/:id/books` | a member | suggest a book (409 if the group is full or already has it) |
| `POST` / `DELETE /books/:id/readers` | a member | join or leave reading a book |
| `PUT /books/:id/progress` | a reader | `{progress}` 0–1, and for a manga `chapter` (as the shelf numbers it) and `chapterProgress` 0–1, both or neither; 409 if you have not joined the book |
| `PUT /books/:id/rating` | a reader | `{rating}` 0.5–5, rounded to half stars, or `null` to clear; 409 if not reading |
| `PUT /books/:id/seen` | a reader | `{upTo}` ms, the newest comment the app showed; answers `{unread}`; 409 if not reading |
| `PUT` / `DELETE /books/:id/review` | a reader | `{rating, text, shareWords}`: see Reviews below; 409 if not reading |
| `PATCH /clubs/:id/membership` | a member | `{displayName}` (three changes per member, `renames_left`), `{color}` 0–15, or `{autoJoin}` |
| `PATCH` / `DELETE /books/:id` | the host | finish or remove a book |

The app decides what to send. The server stores a rating only from
someone reading the book, and never works out averages: the app does
that from the readers it is sent.

### Reviews and finishing together

A review is a reader row's rating, its words (`review`), whether the
words are shared (`share_words`) and when (`reviewed_at`). The stars are
the group's to see the moment you review; the words only if
`shareWords` is not false. Your own words always come back to you.

Reviewing is separate from the rating the app syncs on its own: only a
review counts towards finishing. When everyone reading an open book has
reviewed it, it moves to Finished together (`finishIfEveryoneReviewed`);
the host can still finish one sooner with `PATCH /books/:id`. Finishing
sets `finished_at` and clears `expires_at`, and opening it again does
not bring the deadline back.

### Unread comments

Each reader row has `seen_at`: when that person last opened the book's
comments. A comment is unread if someone else wrote it after that
(`unreadFor(bookID, memberID)`; with no `seen_at` yet, after they
joined the book). It shows up in three places:

- `unread` on each book in `bookFor`, and the total as `unread` in
  `groupFor`. Zero on a book you are not reading, since its comments
  are only shown inside the book.
- `new: true` on each such comment in `threadFor`.
- The answer to `PUT /books/:id/seen`.

`seen` takes `upTo`, the newest comment the app actually showed, not
the time of the request, so a comment posted in between stays unread.
It never moves backwards. Edits do not make a comment unread again.

The first time `seen_at` is added to an existing database, every
reader starts at "now", so an update does not mark every old comment
as new.

### Activity

`GET /clubs/:id/activity?since=` (`activityFor(me, since)`) is what
happened in a member's group that is about them, newest first, for the
app's Activity screen and the notifications it posts. **There is no
push**: the app asks each group it is in, and decides on the phone what
is worth a notification and what is muted. This server never learns.

| `kind` | What | Left out |
| --- | --- | --- |
| `reply` | someone answered one of your comments | |
| `comment` | someone commented in a book you are reading | comments before you joined the book, and **any further on than your progress** (a spoiler); a passage with no `progression` is left out too. A comment on a manga's page (its anchor has a `chapter`) is measured against the reader's `chapter` and `chapter_progress` instead, since `progress` is the whole series: a later chapter is ahead, an earlier one is not. Without the reader's chapter it is left out, unless they have finished (`isAhead`) |
| `joined` | someone joined | people who were there before you |
| `proposed` | someone suggested a book | books from before you joined; the suggester when the group hides suggesters |

Your own doings are never in it. Each event has a stable `id`
(`reply:<comment id>`, `joined:<member id>`, …) that the app uses to
post a notification once. Comment events carry the excerpt (280
characters), `hasMedia`, the book, the thread, the comment and its
anchor, so the app can open the reader at the passage. It looks back
`ACTIVITY_DAYS` (30) and sends at most `ACTIVITY_LIMIT` (100). A member
who has left is gone from the joins, so their words are gone from here
too. `features.activity` says the route is there; an older server
answers 404, and the app says so in Activity.

## Comments: replies, likes, photos, videos and GIFs

| Route | Who | Does |
| --- | --- | --- |
| `POST /threads/:id/comments` | a member | `{body, replyTo, attachments}`: `replyTo` names a comment in the same thread |
| `PUT` / `DELETE /comments/:id/like` | a member | like it or take the like back; answers `{likes, liked}` |
| `POST /clubs/:id/media` | a member | the file itself as the body, `?duration=` for a video; answers the upload to attach |
| `GET /media/:id` | a member of its group | the file, honouring a single byte range so a video can start before it has all arrived |
| `GET /clubs/:id/gifs?q=&offset=` | a member | a Giphy search through this server, trending with no `q`; 404 with no `GIPHY_API_KEY` |
| `GET /gifs/:id` | a member | the GIF's 200-pixel rendition, fetched from Giphy and handed on |

- **Deleting a comment moves its answers up a level**, to whatever it
  was itself answering. Replies are other people's words.
- **An upload is typed from its first bytes**, never from what the
  phone says: JPEG, PNG, GIF, WebP and HEIC photos, MP4 and QuickTime
  videos; anything else is a 415. It is capped per file
  (`MEDIA_MAX_MB`, 25), per video (`MEDIA_MAX_VIDEO_SECONDS`, 60, which
  the phone keeps to by trimming) and per group (`MEDIA_MAX_GROUP_MB`,
  2048).
- **An upload goes up first, then onto a comment by id**, so a slow one
  never holds a comment hostage. A comment carries four attachments at
  most; media must be your own upload in this group and not on another
  comment yet; a GIF is a Giphy id. Uploads nobody used within a day
  are swept every hour, and a deleted comment's files go with it. A
  member can upload 30 files in ten minutes and search GIFs 60 times a
  minute.
- **The phones never talk to Giphy.** The search and the pictures both
  go through this server, so the people in a group only ever talk to
  its host. No key, no GIFs: `features.gifs` is false and the app
  leaves the button out.

## Reports

| Route | Who | Does |
| --- | --- | --- |
| `POST /clubs/:id/reports` | a member | `{memberId, commentId, note}`: someone in the group, optionally one of their comments, and why |
| `GET /clubs/:id/reports` | the host | what is waiting |
| `DELETE /reports/:id` | the host | dismiss one |

A report goes to the host and nowhere else, and does nothing by itself.
The person reported is not told who reported them. The host's count is
`reports` in the group's state, and is zero for everyone else. A member
can send ten reports an hour.

## Invites, joining and leaving

- **Codes are six letters and numbers** from a 31-character alphabet
  with nothing that reads as something else, matched however they are
  typed. The old 12-letter codes still work. `POST /clubs/:id/invites`
  with `{replace: true}` takes the old codes back as it makes a new one.
- **`POST /join/preview` `{code}`** answers which group a code is for —
  its name, colour, host and size — without using the code up, so the
  join screen can show it first.
- **Only wrong codes count toward the limit**: ten in ten minutes
  across the whole server (behind `tailscale serve` everyone arrives
  from one address anyway), and looking and joining share it. Every
  join used to count, which locked out the rest of a group invited all
  at once.
- **Removing a member retires every invite code** the group has. The
  one they joined with would otherwise let them back in under another
  name. Members already in stay; the host makes a fresh code.
- **Leaving, or being removed, takes your words.** Your comments,
  likes, photos and videos in that group go; a thread left with nothing
  in it goes; reports about you go. Answers others wrote to your
  comments stay, moved up a level. The app says so before either
  happens.

## What a server can do: `features`

The group's state carries `features`: `colors`, `replies`, `likes`,
`media`, `gifs`, `reviews`, `reports`, `leaversForgotten`,
`removalRetiresInvites`, `invitePreview`, `activity`, and the limits
`maxUploadMB` and `maxVideoSeconds`. An app newer than the server
leaves out what it cannot do; a server without the field predates all
of them. **Add a flag when you add something the app has to know
about.**

## Profile backups

`GET` / `PUT /accounts/me/profile`, for **any signed-in account, for
itself only**: there is no way to name someone else's. The body is
stored as given in the `profile` table (`account`, `body`,
`updated_at`), up to 4 MB, and the server never looks inside it. The
Backlog is most of that: each title is a catalog entry of a couple of
kilobytes.
`GET` answers 404 until the first save. Deleting an account deletes its
backup.

The app also offers a backup *file* that needs no server at all, so
this route is a convenience for people who run one, not a requirement.

## Shipping a change

```bash
node club/test.mjs                          # all green first
git push                                    # the home server pulls from GitHub
ssh home 'cd ~/shelf-server && git pull --ff-only origin main && docker compose up -d --build club caddy'
```

The club rebuilds in a few seconds; `docker compose ps` should show it
healthy again. New columns are added on that start.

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

Accounts (`accounts.mjs`) and profile backups now exist, and they keep
to this: an account signs in to the *server* and owns one backup blob,
and nothing links it to any membership row. "One name everywhere" is
done by the phone renaming each membership in turn, not by a join on
the server.

### What a club is for

The source ref — `plugin:path`, stamped into every EPUB the pipeline
builds. Two people holding `lightnovelto:/novel/classroom-of-the-elite`
hold the same words, so a comment on a passage means the same thing to
both. Two people holding the same *title* from different sources do
not, which is the case this is careful about.

Manga is the same idea one level up. shelf-manga stamps every chapter's
`ComicInfo.xml` with the series' ref, `sourceId:mangaId`, under the same
vocabulary, so a group's book is a whole series in one scanlation.

A thread stores its anchor as JSON and never interprets it. What makes
a passage findable is a question about the book, and the book is on the
member's own device. The server checks only that there is something to
find. That is one of two things:

- **Words**: `exact`, the passage itself, with `before`, `after`,
  `chapterTitle` and `progression` to narrow the search.
- **A page**: `page`, counted from 0, plus `chapter` for a series read a
  chapter at a time. A comic has no words to quote, and a page is what
  people point at anyway.

### Permissions, as they stand

| Action | Who |
| --- | --- |
| Create a club | the host credential |
| Mint an invite | the owner |
| Look at an invite, join | anyone with a code (rate limited) |
| Leave | yourself — the owner only when last out; your words go with you |
| Remove a member | the owner; their words go, and every invite code |
| Edit or delete a comment | its author, nobody else |
| Reply, like, post photos, videos and GIFs | any member |
| Report a member or a comment | any member, to the owner |
| See and dismiss reports | the owner |
| Suggest a book, join reading it | any member |
| Set progress, a rating, a review, or what you have read | yourself, on a book you are reading |
| Rename yourself, change your colour | yourself; three renames per group |
| Finish or remove a book, change the group's rules and colour | the owner |
| Read or write a profile backup | the signed-in account, its own only |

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

Photos and videos posted in comments are files in `data/media`, one
folder per group, not rows, so each run also mirrors them into
`<BACKUP_DIR>/media`. A mirror, not a copy per snapshot: files are named
by id and never change, so only new ones are copied. One deleted from a
group is deleted from the mirror too, so an older database restored
from it may point at a few pictures that were taken back since. A media
folder that cannot be read at all takes nothing out of the mirror: that
is an accident, not a decision, and the mirror is what is left.

Restoring is in the README. The step people skip is removing the stale
`-wal` and `-shm`, which is how a restore becomes a corruption.

## How content actually arrives (read this first)

Everything on a phone's shelf is **a file in `data/books`**, served by
OPDShelf as an ordinary OPDS entry. There is no second path.

```
shelf-novels  →  EPUB  ┐
                       ├→  data/books  →  opdshelf  →  the app
shelf-manga   →  CBZ   ┘
```

Both fetchers are add-ons in their own repos, joining the `shelf`
network, routed by Caddy at `/discover` and `/manga`. They speak the
**same routes** — `/search`, `/follow`, `/jobs/:id`, `/library`,
`/sync` — which is why the app has one client for both. A fetcher that
is not installed answers 502, which the app treats as "this server
serves books but cannot go and find new ones", a state it has a screen
for.

The important property: a chapter the server fetched is a file you own,
in a format anything can open, with its metadata inside it. It survives
the fetcher, the manga server, and the source going away.

## What `drivers/` was

Deleted. Worth knowing about, because the shape of shelf-manga came
out of it and the git history is where it still lives.

It was the previous design: one HTTP contract over whatever manga
servers you pointed it at, with the app driving them live — searching
their extensions, following series, streaming pages, syncing progress.

That meant two parallel stacks in the app: a file-and-catalog path for
novels and a live-server path for manga, with their own models,
readers, progress and identities. shelf-manga does the same fetching
and writes CBZ files into the catalog instead, so manga and novels
became one thing. Its engine is a descendant of `drivers/suwayomi.mjs`,
and its capability model — `capabilities()` as the whole mechanism,
501 for an unclaimed route, the `baseUrl` / `publicUrl` split — came
from `drivers/contract.mjs`.

Removing it also removed `data/drivers.json`, which was the only file
on this server that held somebody else's password.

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
  included, needs credentials — except `/club/*`, which checks its own
  invite tokens.
- **Port 3005 must never be published.** It answers with the admin
  credential to anyone who signs in.

## Where things live

```
Caddyfile          one origin, six routes, forward_auth to club:3005
docker-compose.yml caddy · opdshelf · club, on a network named `shelf`
install.sh         first run; idempotent
club/server.mjs    routes top to bottom, in the order a client meets them
club/backup.mjs    snapshot, verify, prune
club/accounts.mjs  logins, the non-admin allowlist, lockout
club/test.mjs      300 checks; run it
web/setup.html     pairing page; tokens filled in at request time
data/books/        what OPDShelf serves — shared with shelf-novels
data/club.db       the club; backups beside it in data/backups
data/media/        photos and videos from comments, one folder per group;
                   mirrored into data/backups/media
```
