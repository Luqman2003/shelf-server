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
| manga | [Suwayomi](https://github.com/Suwayomi/Suwayomi-Server) |

Both are add-ons. Neither is required, and the app works with any
catalog that speaks OPDS 1.2 — somebody else's Calibre included.

## What it is

```
caddy      one front door on one port
opdshelf   turns a folder of EPUBs into an OPDS 1.2 catalog
club       accounts and comments for reading groups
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

Other values are documented in `.env.example`.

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
