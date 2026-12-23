#!/usr/bin/env node
// Shelf — book clubs: accounts and invites.
//
// A club is a group of people reading the same book and talking about
// passages in it. The books stay where they are: every member keeps
// their own copy on their own server, and this holds only the things
// that are inherently shared — who is in the club, which edition it
// reads, and (next) the comments.
//
// It runs apart from the discover shim on purpose. That one spawns
// scrapers and writes library.txt, and the people connecting here are
// not the person who owns the box. A mistake in this service should not
// be able to reach that one, so they do not share a process.
//
// What makes a club work at all is the source ref: `plugin:path`, the
// identity stamped into every EPUB this pipeline builds. Two people
// holding the same ref hold the same words, and a comment on a passage
// means the same thing to both of them. Two people holding the same
// *title* from different sources do not, which is the case this is
// careful about.

import { createServer } from "node:http";
import { readFile, writeFile, mkdir, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";

import { startBackups } from "./backup.mjs";
import { createAccounts, catalogPathAllowed, basicCredentials } from "./accounts.mjs";
import { createFilter } from "./words.mjs";

const PORT = Number(process.env.CLUB_PORT || 3002);
// The login check Caddy asks before proxying anything. A port of its
// own, never routed to from outside: its answer carries the admin
// credential, and /club/* is open to anyone with an invite.
const AUTH_PORT = Number(process.env.AUTH_PORT || 3005);
const HOST = process.env.CLUB_HOST || "127.0.0.1";
const DB_PATH = process.env.CLUB_DB || `${process.env.DATA_DIR || "/data"}/club.db`;
// The pairing page, and the origin it tells the phone to use.
const WEB_DIR = process.env.WEB_DIR || "/web";
const BASE_URL = (process.env.BASE_URL || "").replace(/\/+$/, "");

// The admin's credential, the same one the catalog and fetchers know.
// Always an account here, and the only one that can manage the others.
const ADMIN_USER = process.env.ADMIN_USERNAME || "shelf";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";

// Backups. Beside the database by default, because a backup nobody
// configured should still exist; a second disk is better, and is what
// BACKUP_DIR is for.
const BACKUP_DIR = process.env.BACKUP_DIR || `${dirname(DB_PATH)}/backups`;
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP ?? 14);
const BACKUP_INTERVAL_HOURS = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24);

// Photos and short videos posted in comments. Files on disk beside the
// database, one folder per group, named by id; the database knows who
// posted each and where it is used. Backups mirror the folder.
const MEDIA_DIR = process.env.MEDIA_DIR || `${dirname(DB_PATH)}/media`;
/// The largest profile backup taken: name, colour, ratings, reviews and
/// the Backlog.
const PROFILE_MAX_BYTES = 4 * 1024 * 1024;
// Reading places: how many are kept for one account, how many a phone
// may send at once, and how long a book's id and its place may be.
const PLACES_KEPT = 5000;
const PLACES_AT_ONCE = 50;
const PLACE_BOOK_MAX = 1000;
const PLACE_LOCATOR_MAX = 4000;
const PLACES_MAX_BYTES = 1024 * 1024;
// A profile photo is drawn small and fetched by everyone in the group.
const FACE_MAX_BYTES = 2 * 1024 * 1024;
const MEDIA_MAX_BYTES = Number(process.env.MEDIA_MAX_MB || 25) * 1024 * 1024;
// A video is kept short on the phone, which trims before it uploads.
// Said here so the app can tell people the limit this server keeps.
const MEDIA_MAX_VIDEO_SECONDS = Number(process.env.MEDIA_MAX_VIDEO_SECONDS || 60);
// All of one group's photos and videos together.
const MEDIA_MAX_CLUB_BYTES = Number(process.env.MEDIA_MAX_GROUP_MB || 2048) * 1024 * 1024;

// GIFs. Searched and fetched by this server, never by the phones: the
// people in a group only ever talk to its host. Without a key the GIF
// button does not appear. The two bases are overridable for the tests,
// which stand in a fake Giphy rather than calling the real one.
const GIPHY_API_KEY = (process.env.GIPHY_API_KEY || "").trim();
const GIPHY_API_BASE = (process.env.GIPHY_API_BASE || "https://api.giphy.com").replace(/\/+$/, "");
const GIPHY_MEDIA_BASE = (process.env.GIPHY_MEDIA_BASE || "https://media.giphy.com").replace(/\/+$/, "");
const GIPHY_RATING = process.env.GIPHY_RATING || "pg-13";

// Words nobody can post here, on top of the short list in words.mjs.
const refused = createFilter(process.env.BLOCKED_WORDS || "");
// Whole sentences, unlike the other refusals: the app shows these as
// they are, to someone whose comment is still in the box.
const REFUSED = "That has a word this server doesn’t allow. Change it and send it again.";
const REFUSED_NAME = "That name isn’t allowed on this server. Pick another.";

// ------------------------------------------------------------- store

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS club (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    source_ref  TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  -- A member is a person *in one club*. Someone who joins two clubs is
  -- two rows with no link between them: the display name they chose
  -- here is the only thing this server knows about them, and nothing
  -- assembles an identity across clubs. That is the whole privacy
  -- model. There IS an account table now (accounts.mjs), for signing
  -- in to this server, and it is deliberately not referenced from here:
  -- the model holds only while no member row points at an account.
  CREATE TABLE IF NOT EXISTS member (
    id           TEXT PRIMARY KEY,
    club_id      TEXT NOT NULL REFERENCES club(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    role         TEXT NOT NULL,
    joined_at    INTEGER NOT NULL
  );

  -- Invites are stored hashed for the same reason tokens are: the file
  -- is a backup away from somewhere else, and a leaked invite is a
  -- stranger in the club.
  CREATE TABLE IF NOT EXISTS invite (
    code_hash   TEXT PRIMARY KEY,
    club_id     TEXT NOT NULL REFERENCES club(id) ON DELETE CASCADE,
    uses_left   INTEGER NOT NULL,
    expires_at  INTEGER,
    created_at  INTEGER NOT NULL
  );

  -- A thread is one passage somebody wanted to talk about, or one page
  -- of a comic.
  --
  -- The anchor is stored as JSON and never interpreted here: what makes
  -- a passage findable is a question about the book, and the book is on
  -- the member's own device. The server's job is to keep the anchor
  -- exactly as it was written and hand it back, so a reader can match
  -- it against their own copy. Storing a chapter and a progression
  -- beside the quote is what lets a client narrow the search before it
  -- starts, and order threads it cannot place at all.
  CREATE TABLE IF NOT EXISTS thread (
    id          TEXT PRIMARY KEY,
    club_id     TEXT NOT NULL REFERENCES club(id) ON DELETE CASCADE,
    anchor      TEXT NOT NULL,
    created_by  TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS comment (
    id         TEXT PRIMARY KEY,
    thread_id  TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
    member_id  TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS thread_by_club ON thread(club_id);
  CREATE INDEX IF NOT EXISTS comment_by_thread ON comment(thread_id);
  CREATE INDEX IF NOT EXISTS member_by_club ON member(club_id);
  CREATE INDEX IF NOT EXISTS invite_by_club ON invite(club_id);
`);

// Added after the first databases were already in use, so it is a
// migration rather than part of the schema above. Nullable on purpose:
// null means never edited, which is a different thing from edited at
// the moment it was written.
if (!db.prepare("PRAGMA table_info(comment)").all().some((c) => c.name === "edited_at")) {
  db.exec("ALTER TABLE comment ADD COLUMN edited_at INTEGER");
}

// --- groups that read more than one book ---------------------------
//
// A club began as one book. It is now a group with a shelf of its own:
// books someone suggested, the people reading each, and the ones the
// group has finished. `club.source_ref` stays for older apps, which
// still read it as "the" book.
db.exec(`
  CREATE TABLE IF NOT EXISTS book (
    id           TEXT PRIMARY KEY,
    club_id      TEXT NOT NULL REFERENCES club(id) ON DELETE CASCADE,
    source_ref   TEXT NOT NULL,
    title        TEXT NOT NULL DEFAULT '',
    author       TEXT NOT NULL DEFAULT '',
    cover_url    TEXT,
    suggested_by TEXT,
    status       TEXT NOT NULL DEFAULT 'open',
    created_at   INTEGER NOT NULL,
    finished_at  INTEGER,
    expires_at   INTEGER
  );

  -- Who is reading which book, and how far along. Progress is a
  -- fraction, never a location: the group sees that you are halfway,
  -- not which page you were on at 2am.
  CREATE TABLE IF NOT EXISTS reader (
    book_id    TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
    member_id  TEXT NOT NULL REFERENCES member(id) ON DELETE CASCADE,
    progress   REAL NOT NULL DEFAULT 0,
    joined_at  INTEGER NOT NULL,
    PRIMARY KEY (book_id, member_id)
  );

  CREATE INDEX IF NOT EXISTS book_by_club ON book(club_id);
`);

function addColumn(table, column, type) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
// 0 means no limit for both of these.
addColumn("club", "books_at_once", "INTEGER NOT NULL DEFAULT 2");
addColumn("club", "suggest_days", "INTEGER NOT NULL DEFAULT 7");
addColumn("club", "show_suggester", "INTEGER NOT NULL DEFAULT 1");
addColumn("club", "color", "INTEGER NOT NULL DEFAULT 0");
addColumn("member", "renames_left", "INTEGER NOT NULL DEFAULT 3");
addColumn("member", "auto_join", "INTEGER NOT NULL DEFAULT 0");
addColumn("thread", "book_id", "TEXT");
// For a manga read a chapter at a time: the chapter you are in (as the
// shelf numbers it) and how far into it. `progress` is the whole series,
// and a comment on a page knows only its chapter and its place in that.
addColumn("reader", "chapter", "REAL");
addColumn("reader", "chapter_progress", "REAL");
// A reader's stars for a book, 0.5–5, shown to the rest of the group.
// Null until they rate it; their app clears it if they stop sharing.
addColumn("reader", "rating", "REAL");
// When this reader last looked at the book's comments. Anything someone
// else wrote after it is unread. Kept on the server rather than the
// phone so it survives a reinstall and is the same on every device.
// Existing readers start at "now" the first time this column appears,
// so an update does not light up every old comment as new.
const hadSeen = db.prepare("PRAGMA table_info(reader)").all().some((c) => c.name === "seen_at");
addColumn("reader", "seen_at", "INTEGER");
if (!hadSeen) db.prepare("UPDATE reader SET seen_at = ?").run(Date.now());

// --- Washi: colours, replies, likes, media, reviews, reports ----------
//
// A member is one of sixteen colours wherever there is no photo of
// them. Null means they have not picked one and the app derives one
// from the name.
addColumn("member", "color", "INTEGER");
// The photo a member shows in this group, and the group's own: the id of
// an upload. Per group like the name, so a person can look different in
// each, and nothing here says two of them are the same person.
addColumn("member", "photo", "TEXT");
addColumn("club", "photo", "TEXT");
// A comment can answer another comment in the same thread.
addColumn("comment", "reply_to", "TEXT");
// Photos, videos and GIFs on a comment, as JSON: see attachmentsFrom().
addColumn("comment", "attachments", "TEXT");
// A review is the rating, the words if there are any, and when. Words
// can be kept from the group; the rating never is (it is shared the
// moment you review). Reviewing is separate from the rating the app
// syncs on its own: only a review counts towards finishing together.
addColumn("reader", "review", "TEXT");
addColumn("reader", "share_words", "INTEGER NOT NULL DEFAULT 1");
addColumn("reader", "reviewed_at", "INTEGER");

db.exec(`
  CREATE TABLE IF NOT EXISTS comment_like (
    comment_id TEXT NOT NULL REFERENCES comment(id) ON DELETE CASCADE,
    member_id  TEXT NOT NULL REFERENCES member(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (comment_id, member_id)
  );

  -- One uploaded photo or video. The file is MEDIA_DIR/<club>/<id>.
  -- comment_id is set when a comment uses it; one never used within a
  -- day is swept away.
  CREATE TABLE IF NOT EXISTS media (
    id          TEXT PRIMARY KEY,
    club_id     TEXT NOT NULL REFERENCES club(id) ON DELETE CASCADE,
    member_id   TEXT NOT NULL,
    comment_id  TEXT,
    kind        TEXT NOT NULL,
    type        TEXT NOT NULL,
    bytes       INTEGER NOT NULL,
    width       INTEGER,
    height      INTEGER,
    duration    REAL,
    created_at  INTEGER NOT NULL
  );

  -- Somebody told the host about somebody. Nothing happens on its own:
  -- the host reads it and decides.
  CREATE TABLE IF NOT EXISTS report (
    id          TEXT PRIMARY KEY,
    club_id     TEXT NOT NULL REFERENCES club(id) ON DELETE CASCADE,
    reporter_id TEXT NOT NULL,
    member_id   TEXT NOT NULL,
    comment_id  TEXT,
    note        TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS like_by_comment ON comment_like(comment_id);
  CREATE INDEX IF NOT EXISTS media_by_comment ON media(comment_id);
  CREATE INDEX IF NOT EXISTS report_by_club ON report(club_id);
`);

// Every one-book club gets its book as a row, with everyone in it
// reading, and its threads pointed at it.
for (const club of db.prepare(
  "SELECT id, source_ref, created_at FROM club WHERE source_ref != '' AND id NOT IN (SELECT club_id FROM book)"
).all()) {
  const bookID = randomBytes(9).toString("base64url");
  db.prepare("INSERT INTO book (id, club_id, source_ref, created_at) VALUES (?, ?, ?, ?)")
    .run(bookID, club.id, club.source_ref, club.created_at);
  db.prepare("INSERT INTO reader (book_id, member_id, joined_at) SELECT ?, id, joined_at FROM member WHERE club_id = ?")
    .run(bookID, club.id);
  db.prepare("UPDATE thread SET book_id = ? WHERE club_id = ? AND book_id IS NULL").run(bookID, club.id);
}

const accounts = createAccounts(db, { adminUser: ADMIN_USER, adminPassword: ADMIN_PASSWORD });

// A copy of one account's profile — their name, ratings and favourite —
// so a reinstalled phone can have them back. Opaque to the server: the
// app writes it and reads it, and nothing here looks inside. Keyed by
// the login, and like the account table never joined to a member row,
// so it says nothing about which groups that person is in.
db.exec(`
  CREATE TABLE IF NOT EXISTS profile (
    account     TEXT PRIMARY KEY,
    body        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
  );
`);

// Where each account left off in the books it reads from here, so another
// device can carry on. `book` is the catalog's own id for it. `writer` is
// a random name each device makes up for itself, so that it can tell its
// own place from another device's. Never joined to a member row either.
db.exec(`
  CREATE TABLE IF NOT EXISTS place (
    account      TEXT NOT NULL,
    book         TEXT NOT NULL,
    locator      TEXT,
    page         INTEGER,
    progress     REAL NOT NULL,
    writer       TEXT NOT NULL,
    read_at      INTEGER NOT NULL,
    received_at  INTEGER NOT NULL,
    PRIMARY KEY (account, book)
  );
  CREATE INDEX IF NOT EXISTS place_by_age ON place(account, received_at);
`);

/// A place as a phone sends it, checked, or null if it is not one.
///
/// It says how long ago the book was read rather than when, so a phone
/// whose clock is wrong still gets its places in the right order.
function placeFrom(sent, at) {
  const { book, locator = null, page = null, progress, ago } = sent ?? {};
  if (typeof book !== "string" || !book || book.length > PLACE_BOOK_MAX) return null;
  if (locator !== null && (typeof locator !== "string" || locator.length > PLACE_LOCATOR_MAX)) return null;
  if (page !== null && !(Number.isInteger(page) && page > 0)) return null;
  if (typeof progress !== "number" || progress < 0 || progress > 1) return null;
  if (typeof ago !== "number") return null;
  return { book, locator, page, progress, readAt: Math.round(Math.max(at - Math.max(ago, 0), 0)) };
}

/// Keeps the places one device sent, and answers with the books it did
/// not take because another device has read them since.
function keepPlaces(account, writer, places, at) {
  const find = db.prepare("SELECT writer, read_at FROM place WHERE account = ? AND book = ?");
  const keep = db.prepare(
    `INSERT INTO place (account, book, locator, page, progress, writer, read_at, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account, book) DO UPDATE SET
       locator = excluded.locator, page = excluded.page, progress = excluded.progress,
       writer = excluded.writer, read_at = excluded.read_at, received_at = excluded.received_at`
  );
  const newer = [];
  db.exec("BEGIN");
  try {
    for (const place of places) {
      const last = find.get(account, place.book);
      if (last && last.writer !== writer && last.read_at > place.readAt) {
        newer.push(place.book);
        continue;
      }
      keep.run(account, place.book, place.locator, place.page, place.progress, writer, place.readAt, at);
    }
    db.prepare(
      `DELETE FROM place WHERE account = ? AND book IN (
         SELECT book FROM place WHERE account = ? ORDER BY received_at DESC, read_at DESC LIMIT -1 OFFSET ?)`
    ).run(account, account, PLACES_KEPT);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return newer;
}

function removeAccount(name) {
  db.prepare("DELETE FROM profile WHERE account = ?").run(name);
  db.prepare("DELETE FROM place WHERE account = ?").run(name);
  return accounts.remove(name);
}

// -------------------------------------------------------------- bits

const now = () => Date.now();
const id = () => randomBytes(9).toString("base64url");
const secret = () => randomBytes(24).toString("base64url");
const hash = (s) => createHash("sha256").update(s).digest("hex");

/// Compares two strings without leaking where they stop matching.
function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/// An invite code a person has to read off a screen and type into a
/// phone: six letters and numbers that cannot be confused for each
/// other (no O/0, no I/1/l). 31^6 is close to nine hundred million;
/// with joining limited to ten tries in ten minutes, and a code good
/// for a week, guessing one is not a plan.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function inviteCode() {
  // Rejection sampling, so no letter is likelier than another.
  let out = "";
  while (out.length < 6) {
    for (const byte of randomBytes(12)) {
      if (byte < 248 && out.length < 6) out += ALPHABET[byte % ALPHABET.length];
    }
  }
  return out;
}

/// The forms a typed code might match: as typed, without spaces or
/// dashes, and in the older 12-letter XXXX-XXXX-XXXX shape, which is
/// what servers issued before codes were six letters long.
function codeCandidates(raw) {
  const typed = String(raw ?? "").trim().toUpperCase();
  const bare = typed.replace(/[\s-]/g, "");
  const out = new Set([typed, bare]);
  if (bare.length === 12) out.add(`${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8)}`);
  return [...out].filter(Boolean);
}

/// The invite a typed code names, if it can still be used:
/// `{ row }`, or `{ status, error }` saying why not.
function findInvite(raw) {
  const lookup = db.prepare("SELECT code_hash, club_id, uses_left, expires_at FROM invite WHERE code_hash = ?");
  const row = codeCandidates(raw).map((c) => lookup.get(hash(c))).find(Boolean);
  if (!row) return { status: 404, error: "no such invite" };
  if (row.expires_at && row.expires_at < now()) return { status: 410, error: "invite expired" };
  if (row.uses_left < 1) return { status: 410, error: "invite used up" };
  return { row };
}

/// A member's colour: one of the sixteen, or null for "not picked".
/// Undefined when the request did not say.
function colorFrom(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 15) return undefined;
  return n;
}

// ---------------------------------------------------------- requests

function send(res, status, body) {
  const json = JSON.stringify(body ?? {});
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    // Nothing here should sit in a shared cache.
    "cache-control": "no-store",
  });
  res.end(json);
}

const fail = (res, status, error) => send(res, status, { error });

async function readJSON(req, limit = 64 * 1024) {
  const bytes = await readBody(req, limit);
  if (!bytes.length) return {};
  return JSON.parse(bytes.toString("utf8"));
}

/// Who is signed in to this server, from a Basic header: the admin, or
/// one of the accounts the admin made. Null for anyone else.
function signedIn(req) {
  return accounts.login(req).account ?? null;
}

/// Refuses a request that is not signed in, the way a browser expects,
/// so the pairing page prompts for a login rather than showing an error.
function challenge(res, req) {
  const throttled = accounts.login(req).throttled;
  res.writeHead(throttled ? 429 : 401, {
    "www-authenticate": 'Basic realm="Shelf", charset="UTF-8"',
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: throttled ? "too many wrong passwords; wait a few minutes" : "sign in to this server" }));
}

/// The member a bearer token belongs to, or null.
///
/// Looked up by hash, so the token itself is never stored and a dump of
/// this file does not let anyone speak as a member.
function member(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  const row = db
    .prepare("SELECT id, club_id, display_name, role FROM member WHERE token_hash = ?")
    .get(hash(header.slice(7).trim()));
  return row ?? null;
}

// Joining is the one unauthenticated write, so it is the one worth
// slowing down: a code is 6 characters from a 31-letter alphabet, and
// without a limit a patient script could work through them.
const attempts = new Map();
function tooManyAttempts(key, max = 10, windowMs = 10 * 60 * 1000) {
  const cutoff = now() - windowMs;
  const recent = (attempts.get(key) ?? []).filter((t) => t > cutoff);
  recent.push(now());
  attempts.set(key, recent);
  return recent.length > max;
}

// For codes only the misses count: a guesser produces nothing else, and
// a host who invites a dozen people in one evening should not find the
// last few locked out. Looking at an invite and using one share the
// budget, so switching between them buys a guesser nothing.
const misses = new Map();
function tooManyMisses(key, max = 10, windowMs = 10 * 60 * 1000) {
  const cutoff = now() - windowMs;
  const recent = (misses.get(key) ?? []).filter((t) => t > cutoff);
  misses.set(key, recent);
  return recent.length >= max;
}
function missed(key) {
  misses.set(key, [...(misses.get(key) ?? []), now()]);
}

// ------------------------------------------------------------ routes

/// `"` and `&` would otherwise end an attribute or start an entity.
/// The generated password is alphanumeric, but a hand-edited one is
/// whatever someone typed.
function escapeHTML(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function servePairing(req, res, path, account) {
  const file = path === "/setup" ? "setup.html" : "qrcode.js";
  let body;
  try {
    body = await readFile(`${WEB_DIR}/${file}`, "utf8");
  } catch {
    return fail(res, 500, "the pairing page is not installed on this server");
  }

  if (file === "setup.html") {
    // Falls back to the Host header so this is still right on a LAN
    // address, where BASE_URL is often left blank.
    const origin = BASE_URL || `http://${req.headers.host || "localhost:3000"}`;
    // Your own login, which you just typed to get here — never the
    // admin's, unless you are the admin.
    const own = basicCredentials(req.headers.authorization || "");
    body = body
      .replaceAll("__SHELF_URL__", escapeHTML(origin))
      .replaceAll("__SHELF_USER__", escapeHTML(account.name))
      .replaceAll("__SHELF_PASS__", escapeHTML(own?.password ?? ""));
  }

  res.writeHead(200, {
    "content-type": file.endsWith(".js")
      ? "text/javascript; charset=utf-8"
      : "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function route(req, res, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && path === "/healthz") {
    // `photos`, for someone starting a group: there is none to ask yet.
    return send(res, 200, { ok: true, photos: true });
  }

  // --- pairing ------------------------------------------------------
  //
  // This page shows a password — yours, the one you signed in with —
  // so it sits behind a login. Each person who opens it pairs their
  // phone as themselves.
  //
  // It lives here rather than with a fetcher because pairing a phone
  // to this server is a property of the server, not of whatever
  // happens to be filling its shelves. The QR is drawn in the browser,
  // so this adds no dependency.
  if (req.method === "GET" && (path === "/setup" || path === "/setup/qrcode.js")) {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    return servePairing(req, res, path, account);
  }

  // --- accounts -----------------------------------------------------
  //
  // Who you are signed in as, for anyone; the list and the changes to
  // it, for the admin only. A password is returned exactly once, when
  // it is made, and never stored in a form that can be read back.
  if (path === "/accounts/me" && req.method === "GET") {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    // `places`, so the app sends reading places only to a server that
    // keeps them.
    const me = { name: account.name, role: account.role, builtin: account.builtin, places: true };
    // So the app can show the admin that someone is waiting.
    if (account.role === "admin") me.waiting = accounts.waiting().length;
    return send(res, 200, me);
  }

  // Yours to delete without asking the admin. Groups stay: nothing here
  // knows which member rows are the same person, and the app says so.
  if (path === "/accounts/me" && req.method === "DELETE") {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    if (account.builtin) return fail(res, 400, "the admin login lives in the server's .env");
    removeAccount(account.name);
    return send(res, 200, { ok: true });
  }

  // --- your profile backup --------------------------------------------
  //
  // Any signed-in account, for itself only: there is no way to name
  // someone else's.
  if (path === "/accounts/me/profile" && (req.method === "GET" || req.method === "PUT")) {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    if (req.method === "GET") {
      const row = db.prepare("SELECT body, updated_at FROM profile WHERE account = ?").get(account.name);
      if (!row) return fail(res, 404, "no backup yet");
      return send(res, 200, { profile: JSON.parse(row.body), updatedAt: row.updated_at });
    }
    // Room for the Backlog the profile carries: each title is the
    // catalog's whole entry, a couple of kilobytes, and a reading list
    // can run to hundreds.
    const body = await readJSON(req, PROFILE_MAX_BYTES);
    if (!body.profile || typeof body.profile !== "object" || Array.isArray(body.profile)) {
      return fail(res, 400, "profile must be an object");
    }
    const at = now();
    db.prepare(
      `INSERT INTO profile (account, body, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(account) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`
    ).run(account.name, JSON.stringify(body.profile), at);
    return send(res, 200, { updatedAt: at });
  }

  // --- where you left off ---------------------------------------------
  //
  // Any signed-in account, for itself only, like the profile. The book
  // is named in the body and never in the address, because addresses
  // are what proxies write in their logs.
  if (path === "/accounts/me/places" && (req.method === "PUT" || req.method === "DELETE")) {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    if (req.method === "DELETE") {
      db.prepare("DELETE FROM place WHERE account = ?").run(account.name);
      return send(res, 200, { ok: true });
    }
    const body = await readJSON(req, PLACES_MAX_BYTES);
    const at = now();
    const { writer, places: sent } = body;
    if (typeof writer !== "string" || !writer || writer.length > 64) return fail(res, 400, "writer is required");
    if (!Array.isArray(sent) || sent.length > PLACES_AT_ONCE) {
      return fail(res, 400, `places must be a list of at most ${PLACES_AT_ONCE}`);
    }
    const places = sent.map((place) => placeFrom(place, at));
    if (places.includes(null)) return fail(res, 400, "one of those is not a place in a book");
    return send(res, 200, { newer: keepPlaces(account.name, writer, places, at) });
  }

  if (path === "/accounts/me/places/find" && req.method === "POST") {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    const { book } = await readJSON(req);
    if (typeof book !== "string" || !book) return fail(res, 400, "book is required");
    const row = db
      .prepare("SELECT locator, page, progress, writer, read_at FROM place WHERE account = ? AND book = ?")
      .get(account.name, book);
    if (!row) return send(res, 200, { place: null });
    const { read_at: readAt, ...place } = row;
    return send(res, 200, { place: { ...place, ago: Math.max(now() - readAt, 0) } });
  }

  // --- asking for a login -------------------------------------------
  //
  // Open, because the person asking has no login yet. They send a name
  // and a password their phone made up; the admin approves or denies it
  // from the app, and the phone checks back with the id it was given.
  if (path === "/access" && req.method === "POST") {
    const body = await readJSON(req, 4 * 1024);
    const asked = accounts.requestAccess(body.name, body.password);
    if (asked.error) return fail(res, asked.status ?? 400, asked.error);
    return send(res, 202, asked.request);
  }

  const accessMatch = path.match(/^\/access\/([0-9a-f]{32})$/);
  if (accessMatch && req.method === "GET") {
    const status = accounts.requestStatus(accessMatch[1]);
    if (!status) return fail(res, 404, "no such request; it may have expired");
    return send(res, 200, status);
  }

  if (path === "/accounts" || path.startsWith("/accounts/")) {
    const account = signedIn(req);
    if (!account) return challenge(res, req);
    if (account.role !== "admin") return fail(res, 403, "only an admin can manage accounts");

    if (path === "/accounts" && req.method === "GET") {
      return send(res, 200, { accounts: accounts.list() });
    }

    if (path === "/accounts/requests" && req.method === "GET") {
      return send(res, 200, { requests: accounts.waiting() });
    }

    const approveMatch = path.match(/^\/accounts\/requests\/([0-9a-f]{32})\/approve$/);
    if (approveMatch && req.method === "POST") {
      const approved = accounts.approve(approveMatch[1]);
      if (approved.error) return fail(res, approved.status ?? 400, approved.error);
      return send(res, 200, approved);
    }

    const requestMatch = path.match(/^\/accounts\/requests\/([0-9a-f]{32})$/);
    if (requestMatch && req.method === "DELETE") {
      if (!accounts.deny(requestMatch[1])) return fail(res, 404, "no such request waiting");
      return send(res, 200, { ok: true });
    }

    if (path === "/accounts" && req.method === "POST") {
      const body = await readJSON(req);
      const made = accounts.create(body.name, body.role ?? "user");
      if (made.error) return fail(res, made.status ?? 400, made.error);
      return send(res, 201, made);
    }

    const passwordMatch = path.match(/^\/accounts\/([a-z0-9._-]+)\/password$/);
    if (passwordMatch && req.method === "POST") {
      if (passwordMatch[1] === ADMIN_USER) {
        return fail(res, 400, "the admin password lives in the server's .env");
      }
      const reset = accounts.resetPassword(passwordMatch[1]);
      if (reset.error) return fail(res, reset.status ?? 400, reset.error);
      return send(res, 200, reset);
    }

    const nameMatch = path.match(/^\/accounts\/([a-z0-9._-]+)$/);
    if (nameMatch && req.method === "DELETE") {
      if (nameMatch[1] === ADMIN_USER) return fail(res, 400, "the admin account cannot be removed");
      if (!removeAccount(nameMatch[1])) return fail(res, 404, "no such account");
      return send(res, 200, { ok: true });
    }

    return fail(res, 404, "not found");
  }

  // --- someone with a login here creates a club ---------------------
  //
  // Any account, not only the admin: a club costs this server a few
  // rows, and everyone who can sign in here can already make it fetch
  // whole series. People from elsewhere still join by invite.
  if (req.method === "POST" && path === "/clubs") {
    if (!signedIn(req)) return fail(res, 401, "sign in to this server to start a group");

    const body = await readJSON(req);
    const name = String(body.name ?? "").trim();
    const sourceRef = String(body.sourceRef ?? "").trim();
    if (!name) return fail(res, 400, "name is required");
    if (name.length > 60) return fail(res, 400, "that name is too long");
    if (refused(name) || refused(body.displayName ?? "")) return fail(res, 400, REFUSED_NAME);
    // A group can start empty now, and get its first book by
    // suggestion. If one is given, the ref is what makes two people's
    // copies comparable, so it has to be a real one.
    if (sourceRef && !validRef(sourceRef)) {
      return fail(res, 400, "sourceRef must look like plugin:path");
    }

    const clubId = id();
    const memberId = id();
    const token = secret();
    const color = Number.isInteger(body.color) ? Math.abs(body.color) % 16 : Math.floor(Math.random() * 6);
    db.prepare("INSERT INTO club (id, name, source_ref, created_at, color) VALUES (?, ?, ?, ?, ?)")
      .run(clubId, name, sourceRef, now(), color);
    db.prepare(
      "INSERT INTO member (id, club_id, display_name, token_hash, role, joined_at, color) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      memberId, clubId, String(body.displayName ?? "Host").trim().slice(0, 40) || "Host", hash(token), "owner", now(),
      colorFrom(body.memberColor) ?? null
    );
    if (sourceRef) {
      addBook(clubId, memberId, { sourceRef, title: body.title, author: body.author, coverURL: body.coverURL });
    }

    return send(res, 201, { club: { id: clubId, name, sourceRef }, token });
  }

  // --- an owner mints an invite ------------------------------------
  const inviteMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/invites$/);
  if (req.method === "POST" && inviteMatch) {
    const me = member(req);
    if (!me || me.club_id !== inviteMatch[1]) return fail(res, 401, "member token required");
    if (me.role !== "owner") return fail(res, 403, "only the owner can invite");

    const body = await readJSON(req);
    const uses = Math.min(Math.max(Number(body.uses ?? 1), 1), 50);
    const hours = Number(body.expiresInHours ?? 24 * 7);
    const expiresAt = hours > 0 ? now() + hours * 3600_000 : null;

    // "New code" in the group's settings: the old one stops working,
    // so a code that went somewhere it should not can be taken back.
    if (body.replace) db.prepare("DELETE FROM invite WHERE club_id = ?").run(me.club_id);

    const code = inviteCode();
    db.prepare(
      "INSERT INTO invite (code_hash, club_id, uses_left, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(hash(code), me.club_id, uses, expiresAt, now());

    // Returned once and never recoverable: only its hash is kept.
    return send(res, 201, { code, uses, expiresAt });
  }

  // --- what an invite is for, before it is used ---------------------
  //
  // The join screen shows the group's name, colour, host and size, so
  // the person can see it is the group they meant before they appear in
  // it. Nothing is used up. It answers the same question joining does
  // (is this a code?), so it shares joining's limit on wrong guesses.
  if (req.method === "POST" && path === "/join/preview") {
    const body = await readJSON(req);
    if (tooManyMisses("join")) return fail(res, 429, "too many attempts, try later");
    const found = findInvite(body.code);
    if (found.status === 404) missed("join");
    if (found.error) return fail(res, found.status, found.error);
    const club = db.prepare("SELECT id, name, color FROM club WHERE id = ?").get(found.row.club_id);
    if (!club) return fail(res, 404, "club is gone");
    const host = db
      .prepare("SELECT display_name FROM member WHERE club_id = ? AND role = 'owner' ORDER BY joined_at LIMIT 1")
      .get(club.id);
    const members = db.prepare("SELECT COUNT(*) AS n FROM member WHERE club_id = ?").get(club.id).n;
    return send(res, 200, {
      club: { name: club.name, color: club.color },
      host: host?.display_name ?? null,
      members,
      // Asked for on the next screen, before there is a membership to
      // read `features` from.
      photos: true,
    });
  }

  // --- someone joins -----------------------------------------------
  if (req.method === "POST" && path === "/join") {
    const body = await readJSON(req);
    const displayName = String(body.displayName ?? "").trim();

    if (tooManyMisses("join")) return fail(res, 429, "too many attempts, try later");
    if (!displayName) return fail(res, 400, "displayName is required");
    if (displayName.length > 40) return fail(res, 400, "displayName is too long");
    if (refused(displayName)) return fail(res, 400, REFUSED_NAME);

    const found = findInvite(body.code);
    if (found.status === 404) missed("join");
    if (found.error) return fail(res, found.status, found.error);
    const row = found.row;

    const club = db
      .prepare("SELECT id, name, source_ref FROM club WHERE id = ?")
      .get(row.club_id);
    if (!club) return fail(res, 404, "club is gone");

    const token = secret();
    db.prepare(
      "INSERT INTO member (id, club_id, display_name, token_hash, role, joined_at, color) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(id(), club.id, displayName, hash(token), "member", now(), colorFrom(body.color) ?? null);
    db.prepare("UPDATE invite SET uses_left = uses_left - 1 WHERE code_hash = ?").run(row.code_hash);

    // sourceRef comes back on join because it is the first thing the
    // app needs: it checks the member's own library for that ref and,
    // if it is missing, sends them to fetch it themselves. No book is
    // ever transferred between members.
    return send(res, 201, {
      token,
      club: { id: club.id, name: club.name, sourceRef: club.source_ref },
    });
  }

  // --- leaving -----------------------------------------------------
  const leaveMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/membership$/);
  if (req.method === "DELETE" && leaveMatch) {
    const me = member(req);
    if (!me || me.club_id !== leaveMatch[1]) return fail(res, 401, "member token required");

    // An owner leaving while others are still here would strand the
    // club: nobody left could invite, and the roster would outlive the
    // only person able to manage it. Refused with a reason rather than
    // silently reshuffling who is in charge.
    if (me.role === "owner") {
      const others = db
        .prepare("SELECT COUNT(*) AS n FROM member WHERE club_id = ? AND id != ?")
        .get(me.club_id, me.id).n;
      if (others > 0) {
        return fail(res, 409, "the owner cannot leave while other members remain");
      }
    }

    // Their words go with them, as the app tells them before they leave.
    await forgetMember(me);
    db.prepare("DELETE FROM member WHERE id = ?").run(me.id);

    // The last person out takes the club with them, rather than
    // leaving an empty room and its invites alive on someone's disk.
    const left = db
      .prepare("SELECT COUNT(*) AS n FROM member WHERE club_id = ?")
      .get(me.club_id).n;
    if (left === 0) {
      db.prepare("DELETE FROM club WHERE id = ?").run(me.club_id);
      await dropMediaFolder(me.club_id);
    }

    return send(res, 200, { left: true, clubDeleted: left === 0 });
  }

  // --- the owner removes somebody ----------------------------------
  //
  // Separate from leaving, and deliberately not the same thing with a
  // different id: leaving is a member acting on themselves, and this is
  // the owner acting on someone else. The owner is the person whose
  // machine this is, so they are the only one who can.
  const removeMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/members\/([A-Za-z0-9_-]+)$/);
  if (req.method === "DELETE" && removeMatch) {
    const me = member(req);
    if (!me || me.club_id !== removeMatch[1]) return fail(res, 401, "member token required");
    if (me.role !== "owner") return fail(res, 403, "only the owner can remove members");

    // Removing yourself through this route would let an owner empty the
    // club from the roster screen and skip every check leaving makes.
    if (removeMatch[2] === me.id) {
      return fail(res, 409, "use leave to remove yourself");
    }

    const them = db
      .prepare("SELECT id, display_name FROM member WHERE id = ? AND club_id = ?")
      .get(removeMatch[2], me.club_id);
    if (!them) return fail(res, 404, "no such member");

    // Their words go with them, the same as when someone leaves: the
    // app says so before the host confirms. Answers others wrote to
    // them stay (see forgetMember).
    //
    // Their token stops working the moment this row is gone, because
    // every authenticated route looks the member up by it.
    await forgetMember({ id: them.id, club_id: me.club_id });
    db.prepare("DELETE FROM member WHERE id = ?").run(them.id);

    // Whoever was removed still knows the code they joined with, and
    // nothing ties a new member to an old one, so that code has to go
    // or they could walk straight back in under another name. Every
    // code goes: the host makes a fresh one for anybody still to join,
    // as the app's "Remove from group?" says. Members already in stay.
    db.prepare("DELETE FROM invite WHERE club_id = ?").run(me.club_id);

    return send(res, 200, { removed: true, displayName: them.display_name });
  }

  // --- threads on passages -----------------------------------------
  const threadsMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/threads$/);

  if (req.method === "POST" && threadsMatch) {
    const me = member(req);
    if (!me || me.club_id !== threadsMatch[1]) return fail(res, 401, "member token required");

    const body = await readJSON(req);
    const text = String(body.body ?? "").trim();
    const anchor = body.anchor;

    const attached = attachmentsFrom(body.attachments, me);
    if (attached.error) return fail(res, 400, attached.error);
    if (!text && !attached.items.length) return fail(res, 400, "a comment needs something in it");
    if (text.length > 4000) return fail(res, 400, "that comment is too long");
    if (refused(text)) return fail(res, 400, REFUSED);

    // Two kinds of place, and a thread needs one of them.
    //
    // - Words: `exact` is the passage itself and the only part that can
    //   find it again in somebody else's copy.
    // - A page: `page`, counted from 0, and `chapter` when the book is a
    //   series read a chapter at a time. A comic has no words to quote,
    //   and a page is the unit people point at anyway ("the spread on
    //   page 12"). Matching it is safe only because the group's book is
    //   one edition: page 12 of another scanlation is a different page.
    //
    // Without either there is nothing to match on, and a thread that
    // cannot be placed is just a note.
    if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
      return fail(res, 400, "anchor.exact or anchor.page is required");
    }
    const quotes = Boolean(String(anchor.exact ?? "").trim());
    const pages = anchor.page !== undefined;
    if (!quotes && !pages) return fail(res, 400, "anchor.exact or anchor.page is required");
    if (pages) {
      if (!Number.isInteger(anchor.page) || anchor.page < 0 || anchor.page > 100000) {
        return fail(res, 400, "anchor.page is a page number from 0");
      }
      if (anchor.chapter != null && !(typeof anchor.chapter === "number" && Number.isFinite(anchor.chapter))) {
        return fail(res, 400, "anchor.chapter is a number");
      }
    }

    // Which of the group's books the passage is in. Older apps send
    // none; their thread goes on the group's first book.
    let bookID = body.bookId ? String(body.bookId) : null;
    if (bookID) {
      const book = bookRow(bookID);
      if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    } else {
      bookID = db.prepare("SELECT id FROM book WHERE club_id = ? ORDER BY created_at LIMIT 1").get(me.club_id)?.id ?? null;
    }

    const threadID = id();
    const now_ = now();
    db.prepare(
      "INSERT INTO thread (id, club_id, anchor, created_by, created_at, book_id) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(threadID, me.club_id, JSON.stringify(anchor), me.id, now_, bookID);
    const commentID = id();
    db.prepare(
      "INSERT INTO comment (id, thread_id, member_id, body, created_at, attachments) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(commentID, threadID, me.id, text, now_, attached.items.length ? JSON.stringify(attached.items) : null);
    claimMedia(attached.mediaIDs, commentID);

    return send(res, 201, { thread: threadFor(threadID, me) });
  }

  if (req.method === "GET" && threadsMatch) {
    const me = member(req);
    if (!me || me.club_id !== threadsMatch[1]) return fail(res, 401, "member token required");

    // Every thread in the book at once, rather than a request per
    // chapter. A request each time a chapter opens tells the host which
    // chapter you are on and when, which is a reading diary kept on
    // someone else's machine; one request on open tells them only that
    // you opened the book.
    const bookFilter = url.searchParams.get("book");
    const rows = bookFilter
      ? db.prepare("SELECT id FROM thread WHERE club_id = ? AND book_id = ? ORDER BY created_at").all(me.club_id, bookFilter)
      : db.prepare("SELECT id FROM thread WHERE club_id = ? ORDER BY created_at").all(me.club_id);
    return send(res, 200, { threads: rows.map((r) => threadFor(r.id, me)) });
  }

  const commentMatch = path.match(/^\/threads\/([A-Za-z0-9_-]+)\/comments$/);
  if (req.method === "POST" && commentMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");

    const thread = db
      .prepare("SELECT id, club_id FROM thread WHERE id = ?")
      .get(commentMatch[1]);
    if (!thread || thread.club_id !== me.club_id) return fail(res, 404, "no such thread");

    const body = await readJSON(req);
    const text = String(body.body ?? "").trim();
    const attached = attachmentsFrom(body.attachments, me);
    if (attached.error) return fail(res, 400, attached.error);
    if (!text && !attached.items.length) return fail(res, 400, "a reply needs something in it");
    if (text.length > 4000) return fail(res, 400, "that reply is too long");
    if (refused(text)) return fail(res, 400, REFUSED);

    // Answering one comment in particular, not just the thread. It has
    // to be in this thread: a reply cannot reach across passages.
    let replyTo = null;
    if (body.replyTo) {
      const parent = db.prepare("SELECT id FROM comment WHERE id = ? AND thread_id = ?").get(String(body.replyTo), thread.id);
      if (!parent) return fail(res, 404, "no such comment to reply to");
      replyTo = parent.id;
    }

    const commentID = id();
    db.prepare(
      "INSERT INTO comment (id, thread_id, member_id, body, created_at, reply_to, attachments) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(commentID, thread.id, me.id, text, now(), replyTo, attached.items.length ? JSON.stringify(attached.items) : null);
    claimMedia(attached.mediaIDs, commentID);

    return send(res, 201, { thread: threadFor(thread.id, me) });
  }

  const editMatch = path.match(/^\/comments\/([A-Za-z0-9_-]+)$/);
  if (req.method === "PATCH" && editMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");

    const row = db
      .prepare("SELECT id, thread_id, member_id, attachments FROM comment WHERE id = ?")
      .get(editMatch[1]);
    if (!row) return fail(res, 404, "no such comment");
    if (row.member_id !== me.id) return fail(res, 403, "that is not yours to edit");

    const body = await readJSON(req);
    const text = String(body.body ?? "").trim();
    if (!text && !row.attachments) return fail(res, 400, "a comment needs something in it");
    if (text.length > 4000) return fail(res, 400, "that comment is too long");
    if (refused(text)) return fail(res, 400, REFUSED);

    // `edited_at` is kept and handed back, so the app can say a comment
    // was changed. A conversation where someone's words can quietly
    // become different words is a worse thing than an ugly label.
    db.prepare("UPDATE comment SET body = ?, edited_at = ? WHERE id = ?")
      .run(text, now(), row.id);

    return send(res, 200, { thread: threadFor(row.thread_id, me) });
  }

  const deleteMatch = path.match(/^\/comments\/([A-Za-z0-9_-]+)$/);
  if (req.method === "DELETE" && deleteMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");

    const row = db
      .prepare("SELECT id, member_id, reply_to FROM comment WHERE id = ?")
      .get(deleteMatch[1]);
    if (!row) return fail(res, 404, "no such comment");
    // Your own words only. An owner who could delete anyone's would be
    // a moderator, which is a different thing from whoever happens to
    // run the server.
    if (row.member_id !== me.id) return fail(res, 403, "that is not yours to delete");

    // Answers to it move up a level rather than going with it: they
    // are other people's words.
    db.prepare("UPDATE comment SET reply_to = ? WHERE reply_to = ?").run(row.reply_to ?? null, row.id);
    db.prepare("DELETE FROM comment WHERE id = ?").run(row.id);
    await sweepMedia();

    // A thread is the passage plus what was said about it; with nothing
    // said, there is no thread.
    db.exec("DELETE FROM thread WHERE id NOT IN (SELECT thread_id FROM comment)");

    return send(res, 200, { deleted: true });
  }

  // --- who am I ----------------------------------------------------
  if (req.method === "GET" && path === "/me") {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const club = db
      .prepare("SELECT id, name, source_ref FROM club WHERE id = ?")
      .get(me.club_id);
    return send(res, 200, {
      member: { id: me.id, displayName: me.display_name, role: me.role },
      club: { id: club.id, name: club.name, sourceRef: club.source_ref },
    });
  }

  // --- the owner changes the group ----------------------------------
  const clubPatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)$/);
  if (req.method === "PATCH" && clubPatch) {
    const me = member(req);
    if (!me || me.club_id !== clubPatch[1]) return fail(res, 401, "member token required");
    if (me.role !== "owner") return fail(res, 403, "only the host can change the group");

    const body = await readJSON(req);
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return fail(res, 400, "name is required");
      if (name.length > 60) return fail(res, 400, "that name is too long");
      if (refused(name)) return fail(res, 400, REFUSED_NAME);
      db.prepare("UPDATE club SET name = ? WHERE id = ?").run(name, me.club_id);
    }
    const count = (v, max) => Math.min(Math.max(Math.trunc(Number(v)), 0), max);
    if (body.booksAtOnce !== undefined) {
      db.prepare("UPDATE club SET books_at_once = ? WHERE id = ?").run(count(body.booksAtOnce, 20), me.club_id);
    }
    if (body.suggestDays !== undefined) {
      db.prepare("UPDATE club SET suggest_days = ? WHERE id = ?").run(count(body.suggestDays, 365), me.club_id);
    }
    if (body.showSuggester !== undefined) {
      db.prepare("UPDATE club SET show_suggester = ? WHERE id = ?").run(body.showSuggester ? 1 : 0, me.club_id);
    }
    if (body.color !== undefined) {
      db.prepare("UPDATE club SET color = ? WHERE id = ?").run(count(body.color, 15), me.club_id);
    }
    if (body.photo !== undefined) {
      const problem = await setFace("club", me.club_id, body.photo, me);
      if (problem) return fail(res, 400, problem);
    }
    return send(res, 200, groupFor(me));
  }

  // --- the owner ends the group --------------------------------------
  //
  // Everything goes with it: members, books, threads, invites. Every
  // member's token stops working at once, and their apps say so.
  if (req.method === "DELETE" && clubPatch) {
    const me = member(req);
    if (!me || me.club_id !== clubPatch[1]) return fail(res, 401, "member token required");
    if (me.role !== "owner") return fail(res, 403, "only the host can disband the group");
    db.prepare("DELETE FROM club WHERE id = ?").run(me.club_id);
    await dropMediaFolder(me.club_id);
    return send(res, 200, { disbanded: true });
  }

  // --- a member changes how they appear ------------------------------
  if (req.method === "PATCH" && leaveMatch) {
    const me = member(req);
    if (!me || me.club_id !== leaveMatch[1]) return fail(res, 401, "member token required");
    const body = await readJSON(req);
    if (body.displayName !== undefined) {
      const name = String(body.displayName).trim();
      if (!name) return fail(res, 400, "displayName is required");
      if (name.length > 40) return fail(res, 400, "displayName is too long");
      // A limit, so a name cannot be used to impersonate people one
      // afternoon at a time. Unchanged names cost nothing.
      if (name !== me.display_name) {
        if (refused(name)) return fail(res, 400, REFUSED_NAME);
        const left = db.prepare("SELECT renames_left AS n FROM member WHERE id = ?").get(me.id).n;
        if (left < 1) return fail(res, 409, "no name changes left in this group");
        db.prepare("UPDATE member SET display_name = ?, renames_left = renames_left - 1 WHERE id = ?").run(name, me.id);
      }
    }
    if (body.autoJoin !== undefined) {
      db.prepare("UPDATE member SET auto_join = ? WHERE id = ?").run(body.autoJoin ? 1 : 0, me.id);
    }
    if (body.color !== undefined) {
      const color = colorFrom(body.color);
      if (color === undefined) return fail(res, 400, "color is 0 to 15, or null");
      db.prepare("UPDATE member SET color = ? WHERE id = ?").run(color, me.id);
    }
    if (body.photo !== undefined) {
      const problem = await setFace("member", me.id, body.photo, me);
      if (problem) return fail(res, 400, problem);
    }
    return send(res, 200, groupFor(member(req)));
  }

  // --- suggesting a book ---------------------------------------------
  const booksMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/books$/);
  if (req.method === "POST" && booksMatch) {
    const me = member(req);
    if (!me || me.club_id !== booksMatch[1]) return fail(res, 401, "member token required");
    const body = await readJSON(req);
    const sourceRef = String(body.sourceRef ?? "").trim();
    if (!validRef(sourceRef)) return fail(res, 400, "sourceRef must look like plugin:path");

    sweep(me.club_id);
    const club = db.prepare("SELECT books_at_once FROM club WHERE id = ?").get(me.club_id);
    const open = db.prepare("SELECT source_ref FROM book WHERE club_id = ? AND status = 'open'").all(me.club_id);
    if (open.some((b) => b.source_ref === sourceRef)) return fail(res, 409, "the group already has that book");
    if (club.books_at_once > 0 && open.length >= club.books_at_once) {
      return fail(res, 409, `the group reads ${club.books_at_once} at once; finish one first`);
    }

    const bookID = addBook(me.club_id, me.id, {
      sourceRef, title: body.title, author: body.author, coverURL: body.coverURL,
    });
    return send(res, 201, { book: bookFor(bookRow(bookID), me), group: groupFor(me) });
  }

  // --- joining, leaving and reading a book -----------------------------
  const readersMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)\/readers$/);
  if (readersMatch && (req.method === "POST" || req.method === "DELETE")) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const book = bookRow(readersMatch[1]);
    if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    if (req.method === "POST") {
      db.prepare("INSERT OR IGNORE INTO reader (book_id, member_id, joined_at) VALUES (?, ?, ?)").run(book.id, me.id, now());
      settleExpiry(book.id);
    } else {
      db.prepare("DELETE FROM reader WHERE book_id = ? AND member_id = ?").run(book.id, me.id);
    }
    return send(res, 200, { book: bookFor(bookRow(book.id), me) });
  }

  const progressMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)\/progress$/);
  if (req.method === "PUT" && progressMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const book = bookRow(progressMatch[1]);
    if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    const body = await readJSON(req);
    const progress = Math.min(Math.max(Number(body.progress) || 0, 0), 1);
    // Both or neither: a chapter without a place in it says nothing.
    const chapter = Number.isFinite(body.chapter) && Number.isFinite(body.chapterProgress) ? body.chapter : null;
    const inChapter = chapter === null ? null : Math.min(Math.max(body.chapterProgress, 0), 1);
    const changed = db.prepare(
      "UPDATE reader SET progress = ?, chapter = ?, chapter_progress = ? WHERE book_id = ? AND member_id = ?"
    ).run(progress, chapter, inChapter, book.id, me.id).changes;
    if (!changed) return fail(res, 409, "join the book first");
    return send(res, 200, { progress });
  }

  // --- you have read the comments, up to a point ---------------------
  // `upTo` is the newest comment the app actually showed, not the time
  // of the request: a comment that arrives between the two stays unread.
  const seenMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)\/seen$/);
  if (req.method === "PUT" && seenMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const book = bookRow(seenMatch[1]);
    if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    const body = await readJSON(req);
    const upTo = Math.min(Number(body.upTo) || now(), now());
    // Never backwards: two phones on one membership can only move it on.
    const changed = db.prepare(
      "UPDATE reader SET seen_at = MAX(COALESCE(seen_at, 0), ?) WHERE book_id = ? AND member_id = ?"
    ).run(upTo, book.id, me.id).changes;
    if (!changed) return fail(res, 409, "join the book first");
    return send(res, 200, { unread: unreadFor(book.id, me.id) });
  }

  // --- your stars for a book, for the group to see -------------------
  const ratingMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)\/rating$/);
  if (req.method === "PUT" && ratingMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const book = bookRow(ratingMatch[1]);
    if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    const body = await readJSON(req);
    let rating = null;
    if (body.rating !== null && body.rating !== undefined) {
      const n = Number(body.rating);
      if (!Number.isFinite(n) || n < 0.5 || n > 5) return fail(res, 400, "rating is 0.5 to 5, or null");
      rating = Math.round(n * 2) / 2;
    }
    const changed = db.prepare("UPDATE reader SET rating = ? WHERE book_id = ? AND member_id = ?")
      .run(rating, book.id, me.id).changes;
    if (!changed) return fail(res, 409, "join the book first");
    return send(res, 200, { rating });
  }

  // --- the host finishes or removes a book -----------------------------
  const bookMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)$/);
  if (bookMatch && (req.method === "PATCH" || req.method === "DELETE")) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const book = bookRow(bookMatch[1]);
    if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    if (me.role !== "owner") return fail(res, 403, "only the host can do that");
    if (req.method === "DELETE") {
      db.prepare("DELETE FROM book WHERE id = ?").run(book.id);
      db.prepare("DELETE FROM thread WHERE book_id = ?").run(book.id);
      await sweepMedia();
      return send(res, 200, { removed: true });
    }
    const body = await readJSON(req);
    if (body.status === "finished") {
      db.prepare("UPDATE book SET status = 'finished', finished_at = ?, expires_at = NULL WHERE id = ?").run(now(), book.id);
    } else if (body.status === "open") {
      db.prepare("UPDATE book SET status = 'open', finished_at = NULL WHERE id = ?").run(book.id);
    } else {
      return fail(res, 400, "status must be finished or open");
    }
    return send(res, 200, { book: bookFor(bookRow(book.id), me) });
  }

  // --- likes ---------------------------------------------------------
  //
  // A heart on a comment. Yours to give and take back; everyone sees how
  // many, and you see whether one of them is yours.
  const likeMatch = path.match(/^\/comments\/([A-Za-z0-9_-]+)\/like$/);
  if (likeMatch && (req.method === "PUT" || req.method === "DELETE")) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const row = db.prepare(
      "SELECT c.id FROM comment c JOIN thread t ON t.id = c.thread_id WHERE c.id = ? AND t.club_id = ?"
    ).get(likeMatch[1], me.club_id);
    if (!row) return fail(res, 404, "no such comment");
    if (req.method === "PUT") {
      db.prepare("INSERT OR IGNORE INTO comment_like (comment_id, member_id, created_at) VALUES (?, ?, ?)").run(row.id, me.id, now());
    } else {
      db.prepare("DELETE FROM comment_like WHERE comment_id = ? AND member_id = ?").run(row.id, me.id);
    }
    const likes = db.prepare("SELECT COUNT(*) AS n FROM comment_like WHERE comment_id = ?").get(row.id).n;
    return send(res, 200, { likes, liked: req.method === "PUT" });
  }

  // --- photos and videos -----------------------------------------------
  //
  // Uploaded on their own first, then put on a comment by id, so a slow
  // upload never holds a comment hostage. The body is the file itself.
  // What it is comes from its first bytes, not from what the phone says.
  const uploadMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/media$/);
  if (req.method === "POST" && uploadMatch) {
    const me = member(req);
    if (!me || me.club_id !== uploadMatch[1]) return fail(res, 401, "member token required");
    if (tooManyAttempts(`media:${me.id}`, 30, 10 * 60 * 1000)) return fail(res, 429, "too many uploads, try later");

    let bytes;
    try {
      bytes = await readBody(req, MEDIA_MAX_BYTES);
    } catch {
      return fail(res, 413, `photos and videos can be up to ${Math.round(MEDIA_MAX_BYTES / 1048576)} MB`);
    }
    const sniffed = sniffMedia(bytes);
    if (!sniffed) return fail(res, 415, "that is not a photo or a video this server keeps");

    const dimension = (name) => {
      const v = Number(url.searchParams.get(name));
      return Number.isFinite(v) && v > 0 && v < 100000 ? Math.round(v) : null;
    };
    const seconds = Number(url.searchParams.get("duration"));
    const duration = Number.isFinite(seconds) && seconds > 0 ? seconds : null;
    if (sniffed.kind === "video" && duration !== null && duration > MEDIA_MAX_VIDEO_SECONDS + 1) {
      return fail(res, 413, `videos can be up to ${MEDIA_MAX_VIDEO_SECONDS} seconds`);
    }

    await sweepMedia();
    const used = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM media WHERE club_id = ?").get(me.club_id).n;
    if (used + bytes.length > MEDIA_MAX_CLUB_BYTES) return fail(res, 507, "this group has no room left for photos and videos");

    const mediaID = id();
    await mkdir(join(MEDIA_DIR, me.club_id), { recursive: true });
    await writeFile(join(MEDIA_DIR, me.club_id, mediaID), bytes);
    db.prepare(
      `INSERT INTO media (id, club_id, member_id, kind, type, bytes, width, height, duration, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(mediaID, me.club_id, me.id, sniffed.kind, sniffed.type, bytes.length, dimension("width"), dimension("height"), duration, now());
    return send(res, 201, { media: mediaFor(db.prepare("SELECT * FROM media WHERE id = ?").get(mediaID)) });
  }

  const mediaMatch = path.match(/^\/media\/([A-Za-z0-9_-]+)$/);
  if (req.method === "GET" && mediaMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const row = db.prepare("SELECT * FROM media WHERE id = ? AND club_id = ?").get(mediaMatch[1], me.club_id);
    if (!row) return fail(res, 404, "no such photo or video");
    return serveFile(req, res, join(MEDIA_DIR, row.club_id, row.id), row.type);
  }

  // --- GIFs, through this server ---------------------------------------
  //
  // The search goes from here to Giphy, and so do the pictures: a phone
  // in the group only ever talks to its host. With no GIPHY_API_KEY the
  // search answers 404 and the app leaves the GIF button out.
  const gifSearchMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/gifs$/);
  if (req.method === "GET" && gifSearchMatch) {
    const me = member(req);
    if (!me || me.club_id !== gifSearchMatch[1]) return fail(res, 401, "member token required");
    if (!GIPHY_API_KEY) return fail(res, 404, "GIFs are off on this server");
    if (tooManyAttempts(`gifs:${me.id}`, 60, 60 * 1000)) return fail(res, 429, "too many searches, try later");

    const query = String(url.searchParams.get("q") ?? "").trim().slice(0, 50);
    const offset = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("offset")) || 0), 0), 4999);
    const params = new URLSearchParams({ api_key: GIPHY_API_KEY, limit: "24", offset: String(offset), rating: GIPHY_RATING });
    if (query) params.set("q", query);
    let found;
    try {
      const response = await fetch(`${GIPHY_API_BASE}/v1/gifs/${query ? "search" : "trending"}?${params}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`giphy said ${response.status}`);
      found = await response.json();
    } catch (error) {
      console.error(`gif search: ${error.message}`);
      return fail(res, 502, "could not reach Giphy just now");
    }
    const gifs = (Array.isArray(found?.data) ? found.data : [])
      .filter((g) => validGifID(g?.id))
      .map((g) => {
        const still = g.images?.fixed_width ?? {};
        return {
          id: g.id,
          title: String(g.title ?? "").slice(0, 140),
          width: Number(still.width) || 200,
          height: Number(still.height) || 200,
        };
      });
    const total = Number(found?.pagination?.total_count) || 0;
    const next = offset + gifs.length < total && gifs.length ? offset + gifs.length : null;
    return send(res, 200, { gifs, next });
  }

  const gifMatch = path.match(/^\/gifs\/([A-Za-z0-9]+)$/);
  if (req.method === "GET" && gifMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    if (!validGifID(gifMatch[1])) return fail(res, 404, "no such GIF");
    return proxyGif(res, gifMatch[1]);
  }

  // --- reviews -----------------------------------------------------------
  //
  // Stars and, if you like, words. The stars are the group's to see the
  // moment you review; the words only if you share them. When everyone
  // reading the book has reviewed it, it moves to Finished together.
  const reviewMatch = path.match(/^\/books\/([A-Za-z0-9_-]+)\/review$/);
  if (reviewMatch && (req.method === "PUT" || req.method === "DELETE")) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    const book = bookRow(reviewMatch[1]);
    if (!book || book.club_id !== me.club_id) return fail(res, 404, "no such book");
    const reader = db.prepare("SELECT member_id FROM reader WHERE book_id = ? AND member_id = ?").get(book.id, me.id);
    if (!reader) return fail(res, 409, "join the book first");

    if (req.method === "DELETE") {
      db.prepare("UPDATE reader SET review = NULL, reviewed_at = NULL, share_words = 1 WHERE book_id = ? AND member_id = ?")
        .run(book.id, me.id);
      return send(res, 200, { book: bookFor(bookRow(book.id), me) });
    }

    const body = await readJSON(req);
    const n = Number(body.rating);
    if (!Number.isFinite(n) || n < 0.5 || n > 5) return fail(res, 400, "a review needs a rating from 0.5 to 5");
    const words = String(body.text ?? "").trim();
    if (words.length > 8000) return fail(res, 400, "that review is too long");
    // Words kept to yourself are nobody else's to be spared.
    if (body.shareWords !== false && refused(words)) return fail(res, 400, REFUSED);
    db.prepare(
      "UPDATE reader SET rating = ?, review = ?, share_words = ?, reviewed_at = ? WHERE book_id = ? AND member_id = ?"
    ).run(Math.round(n * 2) / 2, words || null, body.shareWords === false ? 0 : 1, now(), book.id, me.id);
    finishIfEveryoneReviewed(book.id);
    return send(res, 200, { book: bookFor(bookRow(book.id), me) });
  }

  // --- telling the host ---------------------------------------------------
  //
  // A report goes to the group's host and nowhere else, and does nothing
  // by itself. The person reported is not told who reported them.
  const reportsMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/reports$/);
  if (reportsMatch && req.method === "POST") {
    const me = member(req);
    if (!me || me.club_id !== reportsMatch[1]) return fail(res, 401, "member token required");
    if (tooManyAttempts(`report:${me.id}`, 10, 60 * 60 * 1000)) return fail(res, 429, "too many reports, try later");
    const body = await readJSON(req);
    const them = db.prepare("SELECT id FROM member WHERE id = ? AND club_id = ?").get(String(body.memberId ?? ""), me.club_id);
    if (!them) return fail(res, 404, "no such member");
    if (them.id === me.id) return fail(res, 400, "you cannot report yourself");
    let commentID = null;
    if (body.commentId) {
      const comment = db.prepare(
        "SELECT c.id FROM comment c JOIN thread t ON t.id = c.thread_id WHERE c.id = ? AND t.club_id = ? AND c.member_id = ?"
      ).get(String(body.commentId), me.club_id, them.id);
      if (!comment) return fail(res, 404, "no such comment");
      commentID = comment.id;
    }
    const note = String(body.note ?? "").trim().slice(0, 1000);
    const reportID = id();
    db.prepare(
      "INSERT INTO report (id, club_id, reporter_id, member_id, comment_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(reportID, me.club_id, me.id, them.id, commentID, note, now());
    return send(res, 201, { reported: true, id: reportID });
  }

  if (reportsMatch && req.method === "GET") {
    const me = member(req);
    if (!me || me.club_id !== reportsMatch[1]) return fail(res, 401, "member token required");
    if (me.role !== "owner") return fail(res, 403, "only the host sees reports");
    const rows = db.prepare(
      `SELECT r.*, m.display_name AS name, m.color AS color, w.display_name AS by_name, c.body AS comment_body
       FROM report r
       LEFT JOIN member m ON m.id = r.member_id
       LEFT JOIN member w ON w.id = r.reporter_id
       LEFT JOIN comment c ON c.id = r.comment_id
       WHERE r.club_id = ? ORDER BY r.created_at DESC`
    ).all(me.club_id);
    return send(res, 200, {
      reports: rows.map((r) => ({
        id: r.id,
        member: { id: r.member_id, displayName: r.name ?? "Someone who left", color: r.color ?? null },
        reportedBy: r.by_name ?? "Someone who left",
        comment: r.comment_id ? { id: r.comment_id, body: r.comment_body ?? null } : null,
        note: r.note,
        createdAt: r.created_at,
      })),
    });
  }

  const reportMatch = path.match(/^\/reports\/([A-Za-z0-9_-]+)$/);
  if (reportMatch && req.method === "DELETE") {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");
    if (me.role !== "owner") return fail(res, 403, "only the host can dismiss a report");
    const gone = db.prepare("DELETE FROM report WHERE id = ? AND club_id = ?").run(reportMatch[1], me.club_id).changes;
    if (!gone) return fail(res, 404, "no such report");
    return send(res, 200, { dismissed: true });
  }

  // --- activity ----------------------------------------------------
  //
  // What happened in the group that is about you, for the app's
  // Activity screen and the notifications it posts itself. There is no
  // push here: each group lives on its own server, so the app asks
  // every group it is in when it opens, and now and then behind the
  // scenes, and decides on the phone what is worth a notification.
  const activityMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)\/activity$/);
  if (req.method === "GET" && activityMatch) {
    const me = member(req);
    if (!me || me.club_id !== activityMatch[1]) return fail(res, 401, "member token required");
    const since = Number(url.searchParams.get("since")) || 0;
    return send(res, 200, { events: activityFor(me, since) });
  }

  // --- the club's roster -------------------------------------------
  const clubMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)$/);
  if (req.method === "GET" && clubMatch) {
    const me = member(req);
    if (!me || me.club_id !== clubMatch[1]) return fail(res, 401, "member token required");
    return send(res, 200, groupFor(me));
  }

  return fail(res, 404, "no such endpoint");
}

// ------------------------------------------------------------- media

/// The raw request body, refusing anything over `limit` bytes.
///
/// One that is too big is still read to its end, and thrown away. Most
/// clients only look for an answer once they have finished sending, so
/// stopping early reaches a phone as a lost connection rather than as
/// "too big", and the half-read connection then fails whatever is sent
/// on it next. Node's own request timeout ends a body that never does.
async function readBody(req, limit) {
  let size = 0;
  let chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) chunks = [];
    else chunks.push(chunk);
  }
  if (size > limit) throw new Error("body too large");
  return Buffer.concat(chunks);
}

/// What a file is, from its first bytes. Only the kinds a phone makes.
function sniffMedia(bytes) {
  if (bytes.length < 12) return null;
  const ascii = (from, to) => bytes.subarray(from, to).toString("latin1");
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { kind: "photo", type: "image/jpeg" };
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { kind: "photo", type: "image/png" };
  }
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return { kind: "photo", type: "image/gif" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { kind: "photo", type: "image/webp" };
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heis"].includes(brand)) return { kind: "photo", type: "image/heic" };
    if (brand === "qt  ") return { kind: "video", type: "video/quicktime" };
    if (["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "M4VH", "M4VP", "dash"].includes(brand)) {
      return { kind: "video", type: "video/mp4" };
    }
  }
  return null;
}

/// A media row as the app sees it. `url` is relative to the club's base.
function mediaFor(m) {
  return {
    id: m.id,
    kind: m.kind,
    type: m.type,
    bytes: m.bytes,
    width: m.width ?? null,
    height: m.height ?? null,
    duration: m.duration ?? null,
    url: `media/${m.id}`,
  };
}

/// Sends a file, honouring a single byte range so a video can be
/// played from the middle.
async function serveFile(req, res, file, type) {
  let size;
  try {
    size = (await stat(file)).size;
  } catch {
    return fail(res, 404, "that file is gone");
  }
  const headers = {
    "content-type": type,
    "x-content-type-options": "nosniff",
    "content-disposition": "inline",
    "accept-ranges": "bytes",
    // An id is never reused for different bytes.
    "cache-control": "private, max-age=31536000, immutable",
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(start, 0);
    end = Math.min(end, size - 1);
    if (start > end) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, "content-length": size });
  createReadStream(file).pipe(res);
}

/// The photos, videos and GIFs a comment carries, checked. Media must
/// be your own upload in this group, not yet on another comment; a GIF
/// is a Giphy id. Four at most.
function attachmentsFrom(list, me) {
  if (list === undefined || list === null) return { items: [], mediaIDs: [] };
  if (!Array.isArray(list)) return { error: "attachments is a list" };
  if (list.length > 4) return { error: "four attachments at most" };
  const items = [];
  const mediaIDs = [];
  for (const raw of list) {
    const kind = String(raw?.kind ?? "");
    if (kind === "gif") {
      if (!validGifID(raw.id)) return { error: "that is not a GIF" };
      const size = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.min(Math.round(Number(v)), 4000) : null);
      items.push({ kind: "gif", id: String(raw.id), width: size(raw.width), height: size(raw.height) });
    } else if (kind === "photo" || kind === "video") {
      const row = db.prepare("SELECT id, kind FROM media WHERE id = ? AND club_id = ? AND member_id = ? AND comment_id IS NULL")
        .get(String(raw.id ?? ""), me.club_id, me.id);
      // A face is replaced and deleted on its own, which would leave a
      // hole in the comment.
      if (!row || row.kind !== kind || isFace(row.id)) return { error: "upload the photo or video first" };
      if (mediaIDs.includes(row.id)) return { error: "the same file twice" };
      items.push({ kind, id: row.id });
      mediaIDs.push(row.id);
    } else {
      return { error: "an attachment is a photo, a video or a GIF" };
    }
  }
  return { items, mediaIDs };
}

function claimMedia(mediaIDs, commentID) {
  for (const mediaID of mediaIDs) db.prepare("UPDATE media SET comment_id = ? WHERE id = ?").run(commentID, mediaID);
}

/// The attachments on a comment, with what the app needs to lay them
/// out before they load.
function attachmentsOf(json) {
  if (!json) return [];
  let items;
  try {
    items = JSON.parse(json);
  } catch {
    return [];
  }
  return items.flatMap((item) => {
    if (item.kind === "gif") return [{ kind: "gif", id: item.id, width: item.width, height: item.height, url: `gifs/${item.id}` }];
    const row = db.prepare("SELECT * FROM media WHERE id = ?").get(item.id);
    return row ? [mediaFor(row)] : [];
  });
}

const isFace = (mediaID) =>
  Boolean(db.prepare("SELECT 1 FROM member WHERE photo = ? UNION SELECT 1 FROM club WHERE photo = ?").get(mediaID, mediaID));

async function dropMedia(mediaID) {
  const row = db.prepare("SELECT id, club_id FROM media WHERE id = ?").get(mediaID);
  if (!row) return;
  await rm(join(MEDIA_DIR, row.club_id, row.id), { force: true }).catch(() => {});
  db.prepare("DELETE FROM media WHERE id = ?").run(row.id);
}

/// Puts one of `me`'s uploads on a member or on the group, or takes the
/// photo off (null). The old one is deleted there and then: somebody
/// changing their photo expects the last one to be gone. Answers with
/// what is wrong, or nothing.
async function setFace(table, rowID, photo, me) {
  const old = db.prepare(`SELECT photo FROM ${table} WHERE id = ?`).get(rowID)?.photo ?? null;
  if (photo === old) return null;
  if (photo !== null) {
    const row = db.prepare(
      "SELECT id, kind, bytes FROM media WHERE id = ? AND club_id = ? AND member_id = ? AND comment_id IS NULL"
    ).get(String(photo), me.club_id, me.id);
    if (!row || row.kind !== "photo" || isFace(row.id)) return "upload the photo first";
    if (row.bytes > FACE_MAX_BYTES) return `a profile photo can be up to ${FACE_MAX_BYTES / 1048576} MB`;
  }
  db.prepare(`UPDATE ${table} SET photo = ? WHERE id = ?`).run(photo, rowID);
  if (old) await dropMedia(old);
  return null;
}

/// Deletes uploads nobody used within a day, and the files of comments
/// that are gone.
async function sweepMedia() {
  const doomed = db.prepare(
    `SELECT id, club_id FROM media
     WHERE (comment_id IS NULL AND created_at < ?
            AND id NOT IN (SELECT photo FROM member WHERE photo IS NOT NULL)
            AND id NOT IN (SELECT photo FROM club WHERE photo IS NOT NULL))
        OR (comment_id IS NOT NULL AND comment_id NOT IN (SELECT id FROM comment))`
  ).all(now() - 86_400_000);
  for (const m of doomed) {
    await rm(join(MEDIA_DIR, m.club_id, m.id), { force: true }).catch(() => {});
    db.prepare("DELETE FROM media WHERE id = ?").run(m.id);
  }
}

/// What someone takes with them when they leave a group or are removed
/// from it: their comments, their likes and their photos and videos,
/// in this group only (a member row is one person in one group). The
/// app tells them, and the host, before either happens.
///
/// Answers other people wrote to their comments are other people's
/// words, so they stay, moved up to whatever the removed comment was
/// itself answering, the way deleting a single comment moves them. A
/// thread left with nothing said in it goes, and so do reports about
/// them: there is nobody left for the host to act on.
async function forgetMember(who) {
  const theirs = new Map(
    db.prepare("SELECT id, reply_to FROM comment WHERE member_id = ?").all(who.id)
      .map((c) => [c.id, c.reply_to ?? null])
  );
  // The first comment up the chain that is not one of theirs.
  const survivor = (commentID) => {
    let at = commentID;
    for (let hops = 0; at && theirs.has(at) && hops < 1000; hops++) at = theirs.get(at);
    return at && !theirs.has(at) ? at : null;
  };
  const move = db.prepare("UPDATE comment SET reply_to = ? WHERE reply_to = ? AND member_id != ?");
  for (const commentID of theirs.keys()) move.run(survivor(commentID), commentID, who.id);
  db.prepare("DELETE FROM comment WHERE member_id = ?").run(who.id);
  db.prepare("DELETE FROM comment_like WHERE member_id = ?").run(who.id);

  for (const m of db.prepare("SELECT id, club_id FROM media WHERE member_id = ?").all(who.id)) {
    await rm(join(MEDIA_DIR, m.club_id, m.id), { force: true }).catch(() => {});
  }
  db.prepare("UPDATE club SET photo = NULL WHERE photo IN (SELECT id FROM media WHERE member_id = ?)").run(who.id);
  db.prepare("DELETE FROM media WHERE member_id = ?").run(who.id);
  db.exec("DELETE FROM thread WHERE id NOT IN (SELECT thread_id FROM comment)");
  db.prepare("DELETE FROM report WHERE member_id = ? AND club_id = ?").run(who.id, who.club_id);
}

async function dropMediaFolder(clubID) {
  if (!/^[A-Za-z0-9_-]+$/.test(clubID)) return;
  await rm(join(MEDIA_DIR, clubID), { recursive: true, force: true }).catch(() => {});
}

// --------------------------------------------------------------- gifs

const validGifID = (value) => typeof value === "string" && /^[A-Za-z0-9]{4,40}$/.test(value);

/// Fetches a GIF from Giphy's media host and hands it on. The 200-pixel
/// wide rendition: small enough for a comment, and every GIF has one.
async function proxyGif(res, gifID) {
  let upstream;
  try {
    upstream = await fetch(`${GIPHY_MEDIA_BASE}/media/${gifID}/200w.gif`, { signal: AbortSignal.timeout(10000) });
  } catch {
    return fail(res, 502, "could not reach Giphy just now");
  }
  if (!upstream.ok) return fail(res, upstream.status === 404 ? 404 : 502, "Giphy does not have that GIF");
  const bytes = Buffer.from(await upstream.arrayBuffer());
  if (bytes.length > 12 * 1024 * 1024 || !(bytes.subarray(0, 3).toString("latin1") === "GIF")) {
    return fail(res, 502, "Giphy sent something that is not a GIF");
  }
  res.writeHead(200, {
    "content-type": "image/gif",
    "content-length": bytes.length,
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=604800",
  });
  res.end(bytes);
}

/// When everyone reading an open book has reviewed it, the group has
/// finished it together.
function finishIfEveryoneReviewed(bookID) {
  const book = bookRow(bookID);
  if (!book || book.status !== "open") return;
  const { readers, reviewed } = db.prepare(
    "SELECT COUNT(*) AS readers, COUNT(reviewed_at) AS reviewed FROM reader WHERE book_id = ?"
  ).get(bookID);
  if (readers > 0 && reviewed === readers) {
    db.prepare("UPDATE book SET status = 'finished', finished_at = ?, expires_at = NULL WHERE id = ?").run(now(), bookID);
  }
}

// ------------------------------------------------------------ groups

const validRef = (ref) => /^[^\s:]+:\S+$/.test(ref);

/// A new book on the group's shelf, with whoever suggested it as its
/// first reader, and anyone who asked to read along automatically.
function addBook(clubID, memberID, { sourceRef, title, author, coverURL }) {
  const club = db.prepare("SELECT suggest_days FROM club WHERE id = ?").get(clubID);
  const bookID = id();
  const at = now();
  db.prepare(
    `INSERT INTO book (id, club_id, source_ref, title, author, cover_url, suggested_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    bookID, clubID, sourceRef,
    String(title ?? "").trim().slice(0, 200), String(author ?? "").trim().slice(0, 200),
    coverURL ? String(coverURL).slice(0, 2000) : null,
    memberID, at, club.suggest_days > 0 ? at + club.suggest_days * 86_400_000 : null
  );
  db.prepare("INSERT INTO reader (book_id, member_id, joined_at) VALUES (?, ?, ?)").run(bookID, memberID, at);
  db.prepare(
    "INSERT OR IGNORE INTO reader (book_id, member_id, joined_at) SELECT ?, id, ? FROM member WHERE club_id = ? AND auto_join = 1"
  ).run(bookID, at, clubID);
  settleExpiry(bookID);
  return bookID;
}

const bookRow = (bookID) => db.prepare("SELECT * FROM book WHERE id = ?").get(bookID);

/// A suggestion stops expiring once a second person reads it.
function settleExpiry(bookID) {
  const n = db.prepare("SELECT COUNT(*) AS n FROM reader WHERE book_id = ?").get(bookID).n;
  if (n >= 2) db.prepare("UPDATE book SET expires_at = NULL WHERE id = ?").run(bookID);
}

/// Clears suggestions nobody joined in time.
function sweep(clubID) {
  db.prepare(
    `DELETE FROM book WHERE club_id = ? AND status = 'open' AND expires_at IS NOT NULL AND expires_at < ?
     AND (SELECT COUNT(*) FROM reader WHERE book_id = book.id) < 2`
  ).run(clubID, now());
}

/// When `memberID` last read this book's comments; anything later by
/// someone else is unread. Null when they are not reading the book,
/// since its comments are only shown inside it.
function seenSince(bookID, memberID) {
  const r = db.prepare("SELECT seen_at, joined_at FROM reader WHERE book_id = ? AND member_id = ?").get(bookID, memberID);
  return r ? r.seen_at ?? r.joined_at : null;
}

/// Comments in a book that `memberID` has not seen. Their own never count.
function unreadFor(bookID, memberID) {
  const since = seenSince(bookID, memberID);
  if (since === null) return 0;
  return db.prepare(
    `SELECT COUNT(*) AS n FROM comment c JOIN thread t ON t.id = c.thread_id
     WHERE t.book_id = ? AND c.member_id != ? AND c.created_at > ?`
  ).get(bookID, memberID, since).n;
}

function bookFor(b, me) {
  const club = db.prepare("SELECT show_suggester FROM club WHERE id = ?").get(b.club_id);
  const readers = db
    .prepare(
      `SELECT r.member_id, r.progress, r.rating, r.review, r.share_words, r.reviewed_at, m.display_name, m.color, m.photo
       FROM reader r JOIN member m ON m.id = r.member_id
       WHERE r.book_id = ? ORDER BY r.joined_at`
    )
    .all(b.id);
  const comments = db
    .prepare("SELECT COUNT(*) AS n FROM comment WHERE thread_id IN (SELECT id FROM thread WHERE book_id = ?)")
    .get(b.id).n;
  const suggester = b.suggested_by
    ? db.prepare("SELECT display_name FROM member WHERE id = ?").get(b.suggested_by)?.display_name
    : null;
  return {
    id: b.id,
    sourceRef: b.source_ref,
    title: b.title,
    author: b.author,
    coverURL: b.cover_url ?? null,
    status: b.status,
    createdAt: b.created_at,
    finishedAt: b.finished_at ?? null,
    expiresAt: b.expires_at ?? null,
    // Off means anonymous to everyone but the person who suggested it.
    suggestedBy: club.show_suggester || b.suggested_by === me.id ? suggester ?? null : null,
    suggestedByYou: b.suggested_by === me.id,
    comments,
    unread: unreadFor(b.id, me.id),
    readers: readers.map((r) => ({
      memberId: r.member_id,
      displayName: r.display_name,
      color: r.color ?? null,
      photo: r.photo ?? null,
      progress: r.progress,
      rating: r.rating ?? null,
      isYou: r.member_id === me.id,
      // A review: the rating is always the group's to see; the words
      // only when they were shared, though you always see your own.
      reviewed: r.reviewed_at !== null && r.reviewed_at !== undefined,
      reviewedAt: r.reviewed_at ?? null,
      review: r.share_words || r.member_id === me.id ? r.review ?? null : null,
      sharesWords: Boolean(r.share_words),
    })),
    reviewed: readers.filter((r) => r.reviewed_at !== null && r.reviewed_at !== undefined).length,
  };
}

/// Everything the group screen draws, in one request.
function groupFor(me) {
  sweep(me.club_id);
  const club = db.prepare("SELECT * FROM club WHERE id = ?").get(me.club_id);
  const self = db.prepare("SELECT display_name, role, renames_left, auto_join, color, photo FROM member WHERE id = ?").get(me.id);
  const members = db
    .prepare("SELECT id, display_name, role, joined_at, color, photo FROM member WHERE club_id = ? ORDER BY joined_at")
    .all(me.club_id);
  const books = db
    .prepare("SELECT * FROM book WHERE club_id = ? ORDER BY COALESCE(finished_at, created_at) DESC")
    .all(me.club_id)
    .map((b) => bookFor(b, me));
  return {
    club: {
      id: club.id,
      name: club.name,
      sourceRef: club.source_ref,
      color: club.color,
      photo: club.photo ?? null,
      booksAtOnce: club.books_at_once,
      suggestDays: club.suggest_days,
      showSuggester: Boolean(club.show_suggester),
    },
    you: {
      id: me.id,
      displayName: self.display_name,
      role: self.role,
      renamesLeft: self.renames_left,
      autoJoin: Boolean(self.auto_join),
      color: self.color ?? null,
      photo: self.photo ?? null,
    },
    // The id is in here so the owner has something to remove a member
    // *by*. It is scoped to this club and means nothing outside it:
    // somebody in two clubs is two rows with two ids and nothing
    // joining them, which is the whole privacy model.
    members: members.map((m) => ({
      id: m.id,
      displayName: m.display_name,
      role: m.role,
      joinedAt: m.joined_at,
      color: m.color ?? null,
      photo: m.photo ?? null,
      isYou: m.id === me.id,
    })),
    books: books.filter((b) => b.status === "open"),
    finished: books.filter((b) => b.status === "finished"),
    // Across every book, for the badge on the group's row.
    unread: books.reduce((n, b) => n + b.unread, 0),
    // Reports waiting for the host. Only the host is told there are any.
    reports: self.role === "owner"
      ? db.prepare("SELECT COUNT(*) AS n FROM report WHERE club_id = ?").get(me.club_id).n
      : 0,
    // What this server can do, so an app newer than it leaves out what
    // it cannot. A server without this field predates all of them.
    features: {
      colors: true,
      replies: true,
      likes: true,
      media: true,
      gifs: Boolean(GIPHY_API_KEY),
      reviews: true,
      reports: true,
      // Leaving or being removed takes that member's comments with
      // them. Before this, their words stayed under "Someone who left".
      leaversForgotten: true,
      // Removing a member retires every invite code the group has, so
      // the one they joined with cannot bring them back.
      removalRetiresInvites: true,
      // POST /join/preview: the group an invite is for, unused.
      invitePreview: true,
      // GET /clubs/:id/activity: replies, comments, joins and proposals.
      activity: true,
      // `photo` on a member and on the group, set with PATCH.
      photos: true,
      maxUploadMB: Math.round(MEDIA_MAX_BYTES / 1048576),
      maxVideoSeconds: MEDIA_MAX_VIDEO_SECONDS,
    },
  };
}

/// How far back Activity looks, and how much of it one request carries.
const ACTIVITY_DAYS = 30;
const ACTIVITY_LIMIT = 100;

/// Whether a comment is further on than a reader has read: a spoiler.
///
/// A manga's comment is on a page of one chapter, and its `progression`
/// is its place in that chapter, so it is measured against the chapter
/// the reader is in, not against `progress`, which is the whole series.
/// Without a place to measure there is no telling, and a spoiler is
/// worse than a missed comment: it counts as ahead.
function isAhead(anchor, reader) {
  const at = Number(anchor.progression);
  const chapter = anchor.chapter;
  if (typeof chapter === "number" && Number.isFinite(chapter)) {
    if ((reader.progress ?? 0) >= 0.995) return false;
    if (reader.at_chapter === null || reader.at_chapter === undefined) return true;
    if (chapter !== reader.at_chapter) return chapter > reader.at_chapter;
    return !Number.isFinite(at) || at > (reader.chapter_progress ?? 0) + 0.005;
  }
  return !Number.isFinite(at) || at > (reader.progress ?? 0) + 0.005;
}

/// What happened in `me`'s group since `since` that is theirs to hear
/// about, newest first:
///
/// - `reply`: someone answered one of their comments.
/// - `comment`: someone commented in a book they are reading, on a
///   passage they have already read past. A comment further on is a
///   spoiler, and is left out until they get there.
/// - `joined`: someone joined after they did.
/// - `proposed`: someone suggested a book after they joined.
///
/// Their own doings are never in it. Whether any of it becomes a
/// notification is the phone's decision, not this server's.
function activityFor(me, since) {
  const floor = Math.max(Number(since) || 0, now() - ACTIVITY_DAYS * 86400_000);
  const club = db.prepare("SELECT show_suggester FROM club WHERE id = ?").get(me.club_id);
  const { joined_at: joinedAt, rowid: joinedRow } = db.prepare("SELECT rowid, joined_at FROM member WHERE id = ?").get(me.id);
  const events = [];

  const anchorOf = (json) => {
    try {
      return JSON.parse(json);
    } catch {
      return {};
    }
  };
  const excerpt = (body) => {
    const flat = String(body ?? "").replace(/\s+/g, " ").trim();
    return flat.length > 280 ? `${flat.slice(0, 279)}…` : flat;
  };
  const commentEvent = (kind, c) => ({
    id: `${kind}:${c.id}`,
    kind,
    at: c.created_at,
    member: { id: c.member_id, displayName: c.display_name, color: c.color ?? null, photo: c.photo ?? null },
    text: excerpt(c.body),
    hasMedia: Boolean(c.attachments),
    bookId: c.book_id ?? null,
    bookTitle: c.title ?? null,
    sourceRef: c.source_ref ?? null,
    threadId: c.thread_id,
    commentId: c.id,
    anchor: anchorOf(c.anchor),
  });

  // Answers to something you said. A member who has left is gone from
  // the join and so from here: their words went with them.
  const replies = db.prepare(
    `SELECT c.id, c.body, c.created_at, c.member_id, c.attachments, c.thread_id,
            m.display_name, m.color, m.photo, t.anchor, t.book_id, b.title, b.source_ref
     FROM comment c
     JOIN comment p ON p.id = c.reply_to
     JOIN thread t ON t.id = c.thread_id
     JOIN member m ON m.id = c.member_id
     LEFT JOIN book b ON b.id = t.book_id
     WHERE t.club_id = ? AND p.member_id = ? AND c.member_id != ? AND c.created_at > ?
     ORDER BY c.created_at DESC LIMIT ?`
  ).all(me.club_id, me.id, me.id, floor, ACTIVITY_LIMIT);
  const answered = new Set(replies.map((c) => c.id));
  for (const c of replies) events.push(commentEvent("reply", c));

  // Everything else said in the books you are reading, since you began
  // reading them, as far as you have read.
  const said = db.prepare(
    `SELECT c.id, c.body, c.created_at, c.member_id, c.attachments, c.thread_id,
            m.display_name, m.color, m.photo, t.anchor, t.book_id, b.title, b.source_ref, r.progress,
            r.chapter AS at_chapter, r.chapter_progress
     FROM comment c
     JOIN thread t ON t.id = c.thread_id
     JOIN member m ON m.id = c.member_id
     JOIN book b ON b.id = t.book_id
     JOIN reader r ON r.book_id = b.id AND r.member_id = ?
     WHERE t.club_id = ? AND c.member_id != ? AND c.created_at > ? AND c.created_at >= r.joined_at
     ORDER BY c.created_at DESC LIMIT ?`
  ).all(me.id, me.club_id, me.id, floor, ACTIVITY_LIMIT);
  for (const c of said) {
    if (answered.has(c.id)) continue;
    if (isAhead(anchorOf(c.anchor), c)) continue;
    events.push(commentEvent("comment", c));
  }

  // Only what happened since you joined: the people who were already
  // here when you came are not news. Two can join in the same
  // millisecond, and then only the row says who was first.
  for (const m of db.prepare(
    `SELECT id, display_name, color, photo, joined_at FROM member
     WHERE club_id = ? AND joined_at > ? AND (joined_at > ? OR (joined_at = ? AND rowid > ?))
     ORDER BY joined_at DESC LIMIT ?`
  ).all(me.club_id, floor, joinedAt, joinedAt, joinedRow, ACTIVITY_LIMIT)) {
    events.push({
      id: `joined:${m.id}`,
      kind: "joined",
      at: m.joined_at,
      member: { id: m.id, displayName: m.display_name, color: m.color ?? null, photo: m.photo ?? null },
    });
  }

  for (const b of db.prepare(
    `SELECT b.id, b.title, b.source_ref, b.created_at, b.suggested_by, m.display_name, m.color, m.photo
     FROM book b LEFT JOIN member m ON m.id = b.suggested_by
     WHERE b.club_id = ? AND b.created_at > ? AND b.created_at >= ? AND (b.suggested_by IS NULL OR b.suggested_by != ?)
     ORDER BY b.created_at DESC LIMIT ?`
  ).all(me.club_id, floor, joinedAt, me.id, ACTIVITY_LIMIT)) {
    // Anonymous when the group says suggestions are, as on the shelf.
    const named = club.show_suggester && b.display_name;
    events.push({
      id: `proposed:${b.id}`,
      kind: "proposed",
      at: b.created_at,
      member: named ? { id: b.suggested_by, displayName: b.display_name, color: b.color ?? null, photo: b.photo ?? null } : null,
      bookId: b.id,
      bookTitle: b.title,
      sourceRef: b.source_ref,
    });
  }

  return events.sort((a, b) => b.at - a.at).slice(0, ACTIVITY_LIMIT);
}

/// One thread with its comments, as the app wants it.
///
/// Display names are resolved here rather than shipped as member ids:
/// the app should never need a second request to know who said
/// something, and a member id is of no use to it otherwise.
///
/// `me` is the member asking. It is only used to mark their own
/// comments, so the app knows which ones to offer an edit on without
/// comparing display names — two members are perfectly free to pick the
/// same one.
function threadFor(threadID, me) {
  const t = db
    .prepare("SELECT id, anchor, created_at, book_id FROM thread WHERE id = ?")
    .get(threadID);
  if (!t) return null;
  const since = me && t.book_id ? seenSince(t.book_id, me.id) : null;

  const comments = db
    .prepare(
      `SELECT c.id, c.body, c.created_at, c.edited_at, c.member_id, c.reply_to, c.attachments, m.display_name, m.color, m.photo,
              (SELECT COUNT(*) FROM comment_like l WHERE l.comment_id = c.id) AS likes,
              (SELECT COUNT(*) FROM comment_like l WHERE l.comment_id = c.id AND l.member_id = ?) AS liked
       FROM comment c LEFT JOIN member m ON m.id = c.member_id
       WHERE c.thread_id = ? ORDER BY c.created_at`
    )
    .all(me?.id ?? "", threadID);

  let anchor = {};
  try {
    anchor = JSON.parse(t.anchor);
  } catch {
    // Stored as written; if it cannot be read back it is of no use to
    // anyone, but the comments still are.
  }

  return {
    id: t.id,
    anchor,
    createdAt: t.created_at,
    comments: comments.map((c) => ({
      id: c.id,
      body: c.body,
      createdAt: c.created_at,
      editedAt: c.edited_at ?? null,
      mine: Boolean(me) && c.member_id === me.id,
      // Someone else's, written since you last opened the comments.
      new: since !== null && c.member_id !== me.id && c.created_at > since,
      // A member who has left keeps their words and loses their name.
      author: c.display_name ?? "Someone who left",
      // Who, within this group only: what the app blocks by. Null once
      // they have left.
      authorId: c.display_name === null || c.display_name === undefined ? null : c.member_id,
      color: c.color ?? null,
      photo: c.photo ?? null,
      replyTo: c.reply_to ?? null,
      likes: c.likes,
      liked: Boolean(c.liked),
      attachments: attachmentsOf(c.attachments),
    })),
  };
}

// ------------------------------------------------------------ server

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  route(req, res, url).catch((error) => {
    // The message may quote the request; the client gets a shape, not
    // an echo of what it sent.
    console.error(`${req.method} ${url.pathname}: ${error.message}`);
    if (!res.headersSent) fail(res, 400, "bad request");
  });
});

// Deliberately no access log. Every request here is a person reading a
// book, and a timestamped line per request is a reading diary kept on
// someone else's machine. The members are told the host can see when
// they are online — that is unavoidable, since they connect to it — but
// this service does not write it down. Caddy in front of it does log,
// which is worth turning off for this route if you mean it.
// --- the login check, for Caddy ----------------------------------------
//
// Asked before anything is proxied to the catalog or a fetcher. On yes
// it hands back the admin credential, which Caddy puts on the request
// in place of the person's own: the upstreams only know that one.
//
// `scope=catalog` also limits what someone other than the admin can
// reach of OPDShelf — the feed and what it links to, not its admin
// pages, which would otherwise act with the admin's rights.
const authServer = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/healthz") return send(res, 200, { ok: true });
  if (url.pathname !== "/auth") return fail(res, 404, "not found");

  const { account, throttled } = accounts.login(req);
  if (!account) {
    res.writeHead(throttled ? 429 : 401, {
      "www-authenticate": 'Basic realm="Shelf", charset="UTF-8"',
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    return res.end(throttled ? "too many wrong passwords; wait a few minutes\n" : "sign in to this server\n");
  }

  const scope = url.searchParams.get("scope") || "catalog";
  if (scope === "catalog" && account.role !== "admin") {
    if (!catalogPathAllowed(req.headers["x-forwarded-uri"])) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end("only the admin can use that\n");
    }
  }

  const upstream = accounts.upstreamHeader();
  res.writeHead(200, {
    ...(upstream ? { "x-shelf-upstream": upstream } : {}),
    "x-shelf-user": account.name,
    "cache-control": "no-store",
  });
  res.end();
});

authServer.listen(AUTH_PORT, HOST, () => {
  console.log(`login check on http://${HOST}:${AUTH_PORT}/auth`);
});

server.listen(PORT, HOST, () => {
  console.log(`club service on http://${HOST}:${PORT}`);
  console.log(`  db: ${DB_PATH}`);
  console.log(`  admin credential: ${ADMIN_PASSWORD ? "set" : "MISSING — nobody can sign in or manage accounts"}`);
  console.log(`  media: ${MEDIA_DIR}; GIFs: ${GIPHY_API_KEY ? "on" : "off (no GIPHY_API_KEY)"}`);

  // After the listen, so a slow first snapshot cannot delay the port
  // coming up and fail the health check.
  startBackups(db, {
    dir: BACKUP_DIR,
    keep: BACKUP_KEEP,
    intervalHours: BACKUP_INTERVAL_HOURS,
    mediaDir: MEDIA_DIR,
  });

  // Uploads nobody put on a comment, cleared once an hour.
  setInterval(() => sweepMedia().catch((error) => console.error(`media sweep: ${error.message}`)), 3600_000).unref();
});
