# Shelf Server

The server side of [Shelf](https://github.com/Luqman2003/Shelf), an iOS
eReader. Run it on a machine you own; the app points at it.

It is a library and a group service, and it ships with no way to go and
*find* books — the same way Jellyfin ships with no media. You fill the
folder yourself, or you install a fetcher beside it.

```bash
git clone https://github.com/Luqman2003/shelf-server
cd shelf-server
./install.sh
```

That writes `.env` with a generated password, builds, starts, and prints
the address, username and password to put into the app.

Then, if you want something filling the shelf for you:

| | |
| --- | --- |
| light novels | [shelf-novels](https://github.com/Luqman2003/shelf-novels) |
| manga | [shelf-manga](https://github.com/Luqman2003/shelf-manga), which runs on [Suwayomi](https://github.com/Suwayomi/Suwayomi-Server) |

Each brings a web page for searching and adding, at `/discover/` and
`/manga/` on your server's address. Both are add-ons. Neither is required, and the app works with any
catalog that speaks OPDS 1.2 — somebody else's Calibre included.

## What it is

```
caddy      one front door on one port
opdshelf   turns a folder of EPUBs into an OPDS 1.2 catalog
club       logins, and accounts and comments for reading groups
```

The club is the part nobody else has built: passage-anchored discussion
across copies of a book that people hold separately, on a machine one
of them owns. Everything else here is plumbing around it.

Caddy is there so the app sees **one origin** — `/` is the catalog,
`/club` is the group service, and `/discover` goes to shelf-novels if
you have it. That matters more than it looks: the app resolves
credentials and cover authentication by origin, so splitting them
across ports would mean several sources, several passwords, and covers
that silently fail to load.

Add-ons join a Docker network called `shelf` and share `./data`, which
is how a fetcher gets EPUBs into the folder the catalog serves. That is
the same division Sonarr and Jellyfin use.

## Requirements

Docker and Compose. That is the whole list — Node and everything else
live inside the images.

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

Other values are documented in `.env.example`. Two you may want for
groups:

- `GIPHY_API_KEY`, for GIFs in comments. The club service does the
  searching and fetches the pictures, so the phones in a group never
  contact Giphy. A key comes from <https://developers.giphy.com> (an
  "API" app, not the SDK). Blank: no GIF button in the app.
- `MEDIA_MAX_MB`, `MEDIA_MAX_VIDEO_SECONDS` and `MEDIA_MAX_GROUP_MB`,
  the caps on photos and short videos in comments: 25 MB a file, 60
  seconds a video and 2 GB a group unless you change them.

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
POST   /club/clubs                       host credential  -> club + owner token
POST   /club/clubs/<id>/invites          owner            -> a six-character code
POST   /club/join/preview    {code}                       -> which group, without using it
POST   /club/join    {code, displayName}                  -> member token + ref
GET    /club/me                          member
GET    /club/clubs/<id>                  member           -> roster
DELETE /club/clubs/<id>/membership       member           -> leaves
DELETE /club/clubs/<id>/members/<mid>    owner            -> removes somebody
GET    /club/clubs/<id>/threads          member           -> every passage
POST   /club/clubs/<id>/threads          member           -> starts one
POST   /club/threads/<tid>/comments      member           -> a comment, or a reply to one
PATCH  /club/comments/<cid>              its author       -> edits it
DELETE /club/comments/<cid>              its author       -> deletes it
PUT    /club/comments/<cid>/like         member           -> likes it (DELETE takes it back)
POST   /club/clubs/<id>/media            member           -> a photo or video to attach
GET    /club/clubs/<id>/gifs?q=          member           -> GIFs, through this server
PUT    /club/books/<bid>/review          reader           -> stars, and words if shared
POST   /club/clubs/<id>/reports          member           -> tells the owner
GET    /club/clubs/<id>/activity?since= member          -> replies, comments, joins, suggestions
```

You can edit and delete your own words and nobody else's — an owner
who could rewrite anyone's comment would be a moderator, which is a
different thing from whoever happens to run the server. An edit is
recorded as one, so a comment cannot quietly become different words.
Leaving a group takes your words with you, and so does being removed
by the owner: your comments, likes, photos and videos in that group go.
Answers other people wrote stay, moved up a level, so the rest of the
conversation still reads. Removing someone also retires every invite
code the group has, so the one they joined with cannot bring them back.

Reports go to the owner and do nothing by themselves; the person
reported is not told who sent one.

A short list of slurs is refused wherever someone's words reach the
others: comments, shared reviews, people's names and groups' names. Add
your own with `BLOCKED_WORDS` in `.env`. Passages from the book are not
checked, and neither are photos.

Activity is what happened in a group that is about you: replies to your
comments, comments in a book you are reading (only up to where you have
read, so nothing is spoiled), people who joined and books suggested
since you joined. The app asks each group for it and posts its own
notifications. There is no push service in the middle, and no server
learns what you mute. It covers the last 30 days, at most 100 events.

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

## Backups

The club database is the one thing on this server that cannot be
fetched again. A book can be re-downloaded from its source; a
conversation about chapter forty cannot.

So the club service backs itself up: every `BACKUP_INTERVAL_HOURS`
(24 by default) it writes a snapshot into `BACKUP_DIR`
(`data/backups`) and keeps the newest `BACKUP_KEEP` of them. One is
taken at startup too, unless there is already a recent one — which
keeps a restarting container from rotating out every real backup.

It uses SQLite's `VACUUM INTO` rather than copying the file. **That
distinction matters.** In WAL mode recent commits live in
`club.db-wal`, not in `club.db`, so copying the one file gives you a
database missing everything since the last checkpoint — which on a
quiet server can be all of it. Every snapshot is opened and
integrity-checked after it is written, and deleted if it does not
come back as a database, because a backup nobody has ever read is a
guess.

To restore, stop the service first, or SQLite will be writing
underneath you:

```bash
docker compose stop club
cp data/backups/club-20261130-031500.db data/club.db
rm -f data/club.db-wal data/club.db-shm
docker compose start club
```

Removing the `-wal` and `-shm` files is part of it, not tidying up: a
stale write-ahead log beside a restored database is how a restore
turns into a corruption.

Photos and videos posted in comments are files in `data/media`, one
folder per group, not rows in the database. Each backup run mirrors
them into `data/backups/media`, in the same layout, so `data/media` can
be put back from there.

## Authentication

Basic auth, with a login per person. The admin's is the one in `.env`;
the admin adds everyone else from the app (Settings → the source →
Accounts), which shows a QR code that signs the other phone in as
themselves. Someone can also ask from their own phone (Add a source →
Ask for one); the admin sees the request in Accounts and lets them in. Everyone shares the books on the server; each person's
shelf and reading position stay on their own phone. Anyone but the
admin can delete their own login from the app (the source → Delete my
login), which deletes their profile backup with it; the nightly copies
in `data/backups` keep both until they age out. Accounts other than
the admin can read and fetch books but cannot reach OPDShelf's admin
pages or upload/delete API.

Caddy checks every request with the club service (an internal port,
3005, never published) and passes the admin credential upstream, so
OPDShelf and the fetchers still know only one secret. `/healthz` is
open; `/club/*` checks its own invite tokens; everything else, including
the pairing page, needs a login.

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

## A public demo

[`demo/`](demo) is a second, separate server filled with public-domain
books and a small reading group, for App Review or for showing someone
what this is. It can run next to the real one.

## Running it without Docker

The compose stack is the supported path. The club service is one file
and Node 22, so `node club/server.mjs` works on its own if you would
rather run it that way — set `CLUB_DB` and the admin credentials, and
put your own reverse proxy in front.

## A note on content

The catalog ships empty and this repo fetches nothing. What ends up in
`data/books` is whatever you put there, or whatever an add-on you chose
to install puts there, and the terms of that are between you and
wherever it came from. Officially published light novels are generally
sold with Adobe DRM, which Readium cannot open.

## Licence

MIT. See [LICENSE](LICENSE).

That covers this code. It says nothing about what you point it at.
