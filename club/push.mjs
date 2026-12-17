// Shelf — notifications the moment something happens.
//
// Apple only takes a notification from whoever holds the app's signing
// key, and that cannot be given to every shelf-server. So this hands
// each one to a relay that has it (relay/). The relay is somebody
// else's machine, so what it is handed is encrypted for the one phone
// it is going to: it learns that a phone has a notification, and not
// from whom, about which book, or what it says.

import { createCipheriv, randomBytes } from "node:crypto";

export const PUSH_KINDS = ["reply", "comment", "joined", "proposed"];

/// The relay takes 3500 characters sealed; this is that, before
/// base64 and the encryption's own 28 bytes.
const MAX_PLAIN = 2500;

const TOKENISH = /^[A-Za-z0-9_-]+$/;

/// What a phone sent to be told at, checked, or an error to send back.
export function pushFrom(body) {
  const handle = String(body.handle ?? "");
  const key = String(body.key ?? "");
  const box = String(body.box ?? "");
  if (!TOKENISH.test(handle) || handle.length > 1024) return { error: "handle is required" };
  if (!TOKENISH.test(key) || Buffer.from(key, "base64url").length !== 32) return { error: "key must be 32 bytes" };
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(box)) return { error: "box is required" };
  if (!Array.isArray(body.kinds)) return { error: "kinds is a list" };
  const kinds = PUSH_KINDS.filter((kind) => body.kinds.includes(kind));
  return { handle, key, box, kinds };
}

/// One event as the phone needs it, encrypted so that only it can read
/// it. The box is bound in, so a notification cannot be passed off as
/// another group's.
export function sealEvent(event, { key, box }) {
  const pack = (text) => Buffer.from(JSON.stringify({
    id: event.id,
    kind: event.kind,
    at: event.at,
    memberId: event.member?.id ?? null,
    name: event.member?.displayName ?? null,
    book: event.bookTitle ?? null,
    text: text || null,
    hasMedia: Boolean(event.hasMedia),
  }));
  let plain = pack(event.text);
  // Characters are up to four bytes each, so it is the bytes that are
  // counted, and the words that give way.
  for (let n = 200; plain.length > MAX_PLAIN && n >= 0; n -= 50) {
    plain = pack([...(event.text ?? "")].slice(0, n).join("") + "…");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64url"), nonce);
  cipher.setAAD(Buffer.from(box));
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

export function createPush(db, { relay, activityFor }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS push (
      member_id   TEXT PRIMARY KEY REFERENCES member(id) ON DELETE CASCADE,
      handle      TEXT NOT NULL,
      key         TEXT NOT NULL,
      box         TEXT NOT NULL,
      kinds       TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);

  const forget = (memberID, handle) =>
    // Only the one that failed: the phone may have renewed it meanwhile.
    db.prepare("DELETE FROM push WHERE member_id = ? AND handle = ?").run(memberID, handle);

  async function deliver(row, event) {
    const body = JSON.stringify({ handle: row.handle, box: row.box, sealed: sealEvent(event, row) });
    for (const wait of [0, 5000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait).unref());
      try {
        const res = await fetch(`${relay}/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel();
        if (res.status === 410) return forget(row.member_id, row.handle);
        // Only the relay or Apple being unwell is worth a second try.
        if (res.status < 500) return;
      } catch {}
    }
  }

  return {
    on: Boolean(relay),

    set(memberID, { handle, key, box, kinds }) {
      db.prepare(
        `INSERT INTO push (member_id, handle, key, box, kinds, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(member_id) DO UPDATE SET handle = excluded.handle, key = excluded.key,
           box = excluded.box, kinds = excluded.kinds, updated_at = excluded.updated_at`
      ).run(memberID, handle, key, box, JSON.stringify(kinds), Date.now());
    },

    clear(memberID) {
      db.prepare("DELETE FROM push WHERE member_id = ?").run(memberID);
    },

    /// Tells everyone in a group who wants to hear about this one thing,
    /// by the id of its row. Who may is asked of `activityFor`, so a
    /// notification can never say what the Activity screen would not: a
    /// spoiler, your own comment, somebody who joined before you.
    ///
    /// Never waited for. A comment is saved whether or not a phone
    /// somewhere hears about it.
    tell(clubID, rowID, at) {
      if (!relay) return;
      const rows = db.prepare(
        "SELECT p.*, m.club_id FROM push p JOIN member m ON m.id = p.member_id WHERE m.club_id = ?"
      ).all(clubID);
      for (const row of rows) {
        try {
          const kinds = JSON.parse(row.kinds);
          const event = activityFor({ id: row.member_id, club_id: clubID }, at - 1)
            .find((e) => e.id === `${e.kind}:${rowID}` && kinds.includes(e.kind));
          if (event) deliver(row, event).catch((error) => console.error(`push: ${error.message}`));
        } catch (error) {
          console.error(`push: ${error.message}`);
        }
      }
    },
  };
}
