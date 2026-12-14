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
- **The address of the server asking,** and when, like any service on the
  internet. It writes neither down. The only thing it logs is Apple's
  reason for refusing something, which names nobody.

A handle ends after 90 days. The app renews it before that, and tells the
server to forget it when you turn notifications off.

## Routes

```
POST /register  {token, topic, sandbox}  -> {handle, expiresAt}
POST /push      {handle, box, sealed}    -> 200 sent
                                            410 the handle or phone is gone: forget it
                                            429 too many for this phone
                                            502 Apple could not be reached, or refused
GET  /healthz
```

## Running it

You need an APNs key from the developer account that signs the app:
**Certificates, Identifiers & Profiles → Keys → +**, with **Apple Push
Notifications service** ticked. The `.p8` file can be downloaded once.
Keep it out of git.

| Setting | What it is |
| --- | --- |
| `APNS_KEY_FILE` | Where the `.p8` file is |
| `APNS_KEY_ID` | The key's ID, ten characters |
| `APNS_TEAM_ID` | The developer account's Team ID |
| `APNS_TOPICS` | The bundle IDs it may send to, separated by commas |
| `RELAY_SECRET` | Seals the handles. `openssl rand -base64 32`. **Changing it ends every handle**, until each phone next opens the app |
| `TRUST_PROXY` | `true` behind a proxy that sets `X-Forwarded-For`, so that callers are counted apart |
| `PORT` | 3010 unless set |

```bash
docker build -t shelf-relay relay
docker run -d --restart unless-stopped -p 127.0.0.1:3010:3010 \
  -v /path/to/key.p8:/key.p8:ro -e APNS_KEY_FILE=/key.p8 \
  --env-file relay.env shelf-relay
```

Phones and servers must reach it over HTTPS, so put something in front.
Then set `PUSH_RELAY` to its address in a server's `.env`, and
`SHELF_PUSH_RELAY` in the app's `Signing.xcconfig` to the same, without
the `https://`.

```bash
node relay/test.mjs
```
