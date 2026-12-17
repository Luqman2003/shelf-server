# The push relay

**You don't need this to run a Shelf server.** It is one small service
that the makers of the app run for everybody. It is here so that anyone
can see what it does with their notifications.

Apple only accepts a notification signed with the app's own key, and that
key can't be given to everyone who runs a server. So the relay holds it,
and passes on what servers send.

## What it can see

- **Not what a notification says.** A group's server encrypts that with a
  key that only it and the phone have. The relay and Apple both pass on
  something they can't read.
- **The phone's address with Apple,** for as long as it takes to send. It
  isn't stored: the relay seals it into a *handle* and gives that to the
  phone, which gives it to the group's server. Each group gets a different
  one, so servers can't compare them.
- **The internet address of whoever asks,** a group's server or a phone
  fetching a handle, and when, like any service on the internet. It writes
  neither down. The only thing it logs is Apple's
  reason for refusing something, which names nobody.

A handle ends after 90 days. The app gets new ones about once a day while
you use it, and tells the server to forget yours when you turn notifications
off.

## Routes

```
POST /register  {token, topic, sandbox}  -> {handle, expiresAt}
POST /push      {handle, box, sealed}    -> 200 sent
                                            410 the handle or phone is gone: forget it
                                            429 too many for this phone
                                            502 Apple could not be reached, or refused
GET  /healthz
```

## Running it at home

On a machine that is always on, with Docker and Tailscale. It can be the
one your Shelf server or the demo is on: it touches neither.

1. In the developer account that signs the app, go to **Certificates,
   Identifiers & Profiles → Keys → +** and tick **Apple Push Notifications
   service**. If it asks, choose both sandbox and production. Download the
   key. **Apple lets you download it once**, so keep a copy somewhere safe,
   and never put it in git.
2. Put the file in this folder, with the name it came with
   (`AuthKey_….p8`).
3. Start it. The first time, it asks for your Team ID and the app's bundle
   IDs.

   ```bash
   ./relay.sh up
   ```
4. Open it to the internet, which is free with Tailscale Funnel. Only the
   relay's own port opens.

   ```bash
   ./relay.sh public
   ```
5. Check it. This also asks Apple whether it accepts the key, and then
   prints the two settings to copy.

   ```bash
   ./relay.sh check
   ```

**Keep the address.** It is built into the app, so if it changes, anyone
who hasn't updated stops getting instant notifications. Renaming the
machine or the tailnet changes it. A domain of your own doesn't have that
problem.

**Keep `.env` too.** It holds the secret that seals the handles. If it is
lost, phones get new handles within a day of next opening the app.

**When it is off,** no group gets instant notifications, on any server. The
app still asks each group for news now and then, so people hear later
rather than never.

## Running it anywhere else

It is one container with no storage. Give it these settings, and put
something with HTTPS in front.

| Setting | What it is |
| --- | --- |
| `APNS_KEY_FILE` | Where the `.p8` file is |
| `APNS_KEY_ID` | The key's ID, ten characters |
| `APNS_TEAM_ID` | The developer account's Team ID |
| `APNS_TOPICS` | The bundle IDs it may send to, separated by commas |
| `RELAY_SECRET` | Seals the handles. `openssl rand -base64 32` |
| `TRUST_PROXY` | `true` behind a proxy that sets `X-Forwarded-For`, so that callers are counted apart |
| `PORT` | 3010 unless set |

## Tests

```bash
node relay/test.mjs
```
