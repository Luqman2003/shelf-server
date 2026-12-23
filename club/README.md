# The club service

Reading groups and logins for a Shelf server. To set one up, see the
[main README](../README.md).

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
PATCH  /club/clubs/<id>/membership       member           -> their name, colour or photo here
PATCH  /club/clubs/<id>                  owner            -> the group's name, photo and rules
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

A member's photo is theirs in one group, like their name: it is an
upload, set with `{"photo": "<media id>"}`, and the server never ties it
to the same person's photo in another group. Replacing or removing it
deletes the old file.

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

It runs as its own service. The people connecting to a club are not the
person who owns the box, so a mistake in club auth should not be able to
reach the books or a fetcher. Invite codes and member tokens are stored
hashed; storage is one SQLite file, built into Node, no dependencies.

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
shelf stays on their own phone. Anyone but the
admin can delete their own login from the app (the source → Delete my
login), which deletes their profile backup and reading places with it;
the nightly copies in `data/backups` keep all of it until they age out.
Accounts other than
the admin can read and fetch books but cannot reach OPDShelf's admin
pages or upload/delete API.

## Reading places

For books read from this server, it keeps where each account left off,
so a second phone or a Mac can carry on from there:

```
PUT    /club/accounts/me/places        the account  -> keeps up to 50 places
POST   /club/accounts/me/places/find   the account  -> its place in one book
DELETE /club/accounts/me/places        the account  -> deletes them all
```

A place is the book's id in the catalog, the page or passage, how far
in that is, and when it was read. The most recently read place wins,
and the server keeps the last 5,000 per account. No account can read
another's, the admin's included, but they are not encrypted: whoever
runs the server can open `data/club.db` and see which books a login has
read, how far and when. Turning off "Keep your place on your server" in
the app (Settings → Reader) deletes them.

## How the login is checked

Caddy checks every request with the club service (an internal port,
3005, never published) and passes the admin credential upstream, so
OPDShelf and the fetchers still know only one secret. `/healthz` is
open; `/club/*` checks its own invite tokens; everything else, including
the pairing page, needs a login.
