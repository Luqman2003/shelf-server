# The public demo

A Shelf server anyone with the login can try: five novels and a 1905
comic, all in the public domain, and a reading group with comments in it.
App Review needs one, because the app opens empty without a server.

It can run on the same machine as a real Shelf server. The two share
nothing: not the books, the logins, the groups or the port. There is
nothing in it that fetches books from anywhere else.

## Set it up

On the machine that will host it, with Docker and Tailscale running:

```bash
git pull
cd demo
./demo.sh up
./demo.sh public
./demo.sh check
./demo.sh notes
```

- `up` starts it and fills it, which takes a few minutes the first time.
- `public` opens it to the internet with Tailscale Funnel, free, at
  `https://<machine>.<tailnet>.ts.net:8443`, or `:10000` if something
  else has 8443. The first time, Tailscale may print a link where you
  allow Funnel. Open it, then run `public` again. Only that one port is
  opened, so a real server on 443 stays private.
- On Linux, Tailscale may answer "Access denied". Run
  `sudo tailscale set --operator=$USER` once.
- `check` tries it at its public address. Try it once on a phone with
  Tailscale and Wi-Fi off as well: that is how App Review will reach it.
- `notes` prints the text for "App Review Information" in App Store
  Connect, with the login and the invite code.

Keep it running until the app is approved, and start it again before each
update you submit.

## Hosting it elsewhere

GitHub cannot run it: GitHub Pages only serves files, and this is a
program with a database. Without a machine at home, any small rented
server with Docker works. Put something that does HTTPS in front of
`127.0.0.1:3400` and name its address:

```bash
./demo.sh up https://demo.example.com
```

An iPhone refuses an address that is not HTTPS.

## What a break-in could reach

Strangers can reach this, so it is set up as if somebody will break in:

- Caddy, the catalog and the club handle what strangers send, and have no
  way out: not to the internet, not to your other devices, not to the
  machine they run on. `./demo.sh check` tests that they cannot.
- Two containers can reach out. `door` passes connections to Caddy
  without reading them. `keeper` downloads the books, and accepts nothing
  from anyone.
- Nothing runs as root, and only the club's database and the keeper's own
  files can be written to.
- Visitors' photos are held in memory, 256 MB at most over all groups,
  and are gone after a restart. The database and the logs stop growing at
  a set size, and each container has a memory limit.

A hole in Docker or in Linux itself would still get past all this, so
close it when you are done: `./demo.sh private`, then `./demo.sh down`.
Funnel stays on after a restart until you do.

If photos stop uploading, somebody has filled the space:
`docker compose restart club` empties it.

## What looks after it

The `keeper` checks every minute. If the login, the group or the invite
code is gone, it makes it again. If the invite code ever has to change,
it says so in `docker compose logs keeper`; copy the new `notes` into App
Store Connect.

It does not tidy up after visitors: comments they leave stay. Look at the
group before each submission, and run `./demo.sh reset` if it is a mess.

`.env` holds the passwords and `data/` holds everything else. Neither is
committed. `./demo.sh reset` starts over with a new group and a new code,
and keeps the books.

## Where the books come from

The novels are from [Project Gutenberg](https://www.gutenberg.org), the
comic pages from [Wikimedia Commons](https://commons.wikimedia.org/wiki/Category:Little_Nemo_in_Slumberland,_1905).
They are downloaded once, slowly, because both sites turn away anything
that asks too fast. The list is in [`keeper/content.mjs`](keeper/content.mjs).
