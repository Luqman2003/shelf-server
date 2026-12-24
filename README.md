# Shelf Server

The server for [Shelf](https://luqman2003.github.io/shelf-server/), an
iPhone reading app. It holds your books and your reading groups, on a
machine you own.

**Like Shelf?** It's free and has no ads. You can help us keep going by
[buying us a coffee on Ko-fi](https://ko-fi.com/luqmanshibly).

New to this? [The setup guide](https://luqman2003.github.io/shelf-server/setup)
goes one step at a time, with pictures.

## What you need

- A Mac, Linux or Windows computer that stays on, with Docker and Docker
  Compose. On Windows, run everything below in Ubuntu (WSL), with its
  integration turned on in Docker Desktop.
- [Tailscale](https://tailscale.com), if you want to read away from home.

## Set it up

```bash
git clone https://github.com/Luqman2003/shelf-server
cd shelf-server
./install.sh
```

This starts the server and prints an address, a username and a password,
and a page with a QR code. Open that page and scan the code with your
iPhone's Camera. Or type them in: in Discover, tap the server button, then +.

## Add books

Put EPUB files in `data/books`. They show up in the app by themselves.

## Find manga and light novels

Shelf Server has no way to find books by itself. Two optional add-ons run
beside it, each with a web page where you search and add. You can run
either one or both:

- Manga, at `<your address>/manga/`:
  [shelf-manga](https://github.com/Luqman2003/shelf-manga)
- Light novels, at `<your address>/discover/`:
  [shelf-novels](https://github.com/Luqman2003/shelf-novels)

If an add-on isn't installed or isn't running, its address shows a page
that says so and links to both. That page is `web/addon.html`. It is sent
with status 502, and so is everything else under that address, because
that is how the app knows the add-on isn't there.

## Read away from home

An iPhone only connects to an address outside your home if it is HTTPS.
Tailscale gives you one for free:

1. Install Tailscale on the server and on your iPhone, with the same
   account.
2. Turn on HTTPS certificates in the Tailscale admin console.
3. On the server, run:

```bash
sudo tailscale serve --bg --https=443 http://127.0.0.1:3000
```

4. It prints an `https://` address. Run `./install.sh https://that-address`
   to save it, then use the same address in the app.

## Let friends in without Tailscale

The steps above reach only phones on your own Tailscale account. To let
anyone with a login connect, share the same address with the whole
internet, using Tailscale Funnel:

```bash
sudo tailscale funnel --bg --https=443 http://127.0.0.1:3000
```

The first time, Tailscale may print a link where you allow Funnel. The
address stays the same. Strangers can find it, but they can't see your
books or groups without a login or an invite code. Keep the server up to
date, and only let in people you know.

Friends tap the server button in Discover, then +, then "No login? Ask for
one", and type your address with the `https://`. You let them in under Accounts.

To make it private again:

```bash
sudo tailscale funnel --https=443 off
sudo tailscale serve --bg --https=443 http://127.0.0.1:3000
```

## Add people

In the app, go to Settings, Servers, your server, Accounts. Adding someone
shows a QR code that signs their phone in.

## Settings

They are in `.env`, which `install.sh` writes for you.
[`.env.example`](.env.example) explains each one. After a change, run
`docker compose up -d`.

| Setting | What it does |
| --- | --- |
| `BASE_URL` | The address your phone uses. If you can see books but not download them, this is wrong. |
| `GIPHY_API_KEY` | Turns on GIFs in comments. Get a key from [Giphy](https://developers.giphy.com) (an "API" app, not the SDK). |
| `MEDIA_MAX_MB`, `MEDIA_MAX_VIDEO_SECONDS`, `MEDIA_MAX_GROUP_MB` | Limits on photos and videos in comments. |
| `BLOCKED_WORDS` | More words nobody can post, on top of a short built-in list. |

## Update it

```bash
git pull
./install.sh
```

## Restore a backup

The server backs up your groups and logins every day to `data/backups`.
To go back to one:

```bash
docker compose stop club
sudo cp data/backups/club-20261130-031500.db data/club.db
sudo rm -f data/club.db-wal data/club.db-shm
docker compose start club
```

Don't skip the `rm`: those two files belong to the old database and would
damage the restored one.

## Licence

MIT. See [LICENSE](LICENSE).
