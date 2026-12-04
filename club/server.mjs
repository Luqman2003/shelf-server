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
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";

import { startBackups } from "./backup.mjs";
import { createAccounts, catalogPathAllowed, basicCredentials } from "./accounts.mjs";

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
/// phone. Digits and letters that cannot be confused for each other:
/// no O/0, no I/1/l.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function inviteCode() {
  const bytes = randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i++) {
    if (i === 4 || i === 8) out += "-";
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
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
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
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
// slowing down: a code is 12 characters from a 31-letter alphabet, and
// without a limit a patient script could work through them.
const attempts = new Map();
function tooManyAttempts(key, max = 10, windowMs = 10 * 60 * 1000) {
  const cutoff = now() - windowMs;
  const recent = (attempts.get(key) ?? []).filter((t) => t > cutoff);
  recent.push(now());
  attempts.set(key, recent);
  return recent.length > max;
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
    return send(res, 200, { ok: true });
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
    const me = { name: account.name, role: account.role, builtin: account.builtin };
    // So the app can show the admin that someone is waiting.
    if (account.role === "admin") me.waiting = accounts.waiting().length;
    return send(res, 200, me);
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
    const body = await readJSON(req, 512 * 1024);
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
      if (!accounts.remove(nameMatch[1])) return fail(res, 404, "no such account");
      db.prepare("DELETE FROM profile WHERE account = ?").run(nameMatch[1]);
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
      "INSERT INTO member (id, club_id, display_name, token_hash, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(memberId, clubId, String(body.displayName ?? "Host").trim().slice(0, 40) || "Host", hash(token), "owner", now());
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

    const code = inviteCode();
    db.prepare(
      "INSERT INTO invite (code_hash, club_id, uses_left, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(hash(code), me.club_id, uses, expiresAt, now());

    // Returned once and never recoverable: only its hash is kept.
    return send(res, 201, { code, uses, expiresAt });
  }

  // --- someone joins -----------------------------------------------
  if (req.method === "POST" && path === "/join") {
    const body = await readJSON(req);
    const code = String(body.code ?? "").trim().toUpperCase();
    const displayName = String(body.displayName ?? "").trim();

    if (tooManyAttempts("join")) return fail(res, 429, "too many attempts, try later");
    if (!displayName) return fail(res, 400, "displayName is required");
    if (displayName.length > 40) return fail(res, 400, "displayName is too long");

    const row = db
      .prepare("SELECT code_hash, club_id, uses_left, expires_at FROM invite WHERE code_hash = ?")
      .get(hash(code));
    if (!row) return fail(res, 404, "no such invite");
    if (row.expires_at && row.expires_at < now()) return fail(res, 410, "invite expired");
    if (row.uses_left < 1) return fail(res, 410, "invite used up");

    const club = db
      .prepare("SELECT id, name, source_ref FROM club WHERE id = ?")
      .get(row.club_id);
    if (!club) return fail(res, 404, "club is gone");

    const token = secret();
    db.prepare(
      "INSERT INTO member (id, club_id, display_name, token_hash, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(id(), club.id, displayName, hash(token), "member", now());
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

    db.prepare("DELETE FROM member WHERE id = ?").run(me.id);

    // The last person out takes the club with them, rather than
    // leaving an empty room and its invites alive on someone's disk.
    const left = db
      .prepare("SELECT COUNT(*) AS n FROM member WHERE club_id = ?")
      .get(me.club_id).n;
    if (left === 0) {
      db.prepare("DELETE FROM club WHERE id = ?").run(me.club_id);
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

    // Their words stay. The thread is the club's, and deleting a
    // member's side of a conversation would leave the other half
    // answering nobody — `threadFor` already renders an author with no
    // member row as "Someone who left", which is now also true.
    //
    // Their token stops working the moment this row is gone, because
    // every authenticated route looks the member up by it.
    db.prepare("DELETE FROM member WHERE id = ?").run(them.id);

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

    if (!text) return fail(res, 400, "a comment needs something in it");
    if (text.length > 4000) return fail(res, 400, "that comment is too long");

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
    db.prepare(
      "INSERT INTO comment (id, thread_id, member_id, body, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(id(), threadID, me.id, text, now_);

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
    if (!text) return fail(res, 400, "a reply needs something in it");
    if (text.length > 4000) return fail(res, 400, "that reply is too long");

    db.prepare(
      "INSERT INTO comment (id, thread_id, member_id, body, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(id(), thread.id, me.id, text, now());

    return send(res, 201, { thread: threadFor(thread.id, me) });
  }

  const editMatch = path.match(/^\/comments\/([A-Za-z0-9_-]+)$/);
  if (req.method === "PATCH" && editMatch) {
    const me = member(req);
    if (!me) return fail(res, 401, "member token required");

    const row = db
      .prepare("SELECT id, thread_id, member_id FROM comment WHERE id = ?")
      .get(editMatch[1]);
    if (!row) return fail(res, 404, "no such comment");
    if (row.member_id !== me.id) return fail(res, 403, "that is not yours to edit");

    const body = await readJSON(req);
    const text = String(body.body ?? "").trim();
    if (!text) return fail(res, 400, "a comment needs something in it");
    if (text.length > 4000) return fail(res, 400, "that comment is too long");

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
      .prepare("SELECT id, member_id FROM comment WHERE id = ?")
      .get(deleteMatch[1]);
    if (!row) return fail(res, 404, "no such comment");
    // Your own words only. An owner who could delete anyone's would be
    // a moderator, which is a different thing from whoever happens to
    // run the server.
    if (row.member_id !== me.id) return fail(res, 403, "that is not yours to delete");

    db.prepare("DELETE FROM comment WHERE id = ?").run(row.id);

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
        const left = db.prepare("SELECT renames_left AS n FROM member WHERE id = ?").get(me.id).n;
        if (left < 1) return fail(res, 409, "no name changes left in this group");
        db.prepare("UPDATE member SET display_name = ?, renames_left = renames_left - 1 WHERE id = ?").run(name, me.id);
      }
    }
    if (body.autoJoin !== undefined) {
      db.prepare("UPDATE member SET auto_join = ? WHERE id = ?").run(body.autoJoin ? 1 : 0, me.id);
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
    const changed = db.prepare("UPDATE reader SET progress = ? WHERE book_id = ? AND member_id = ?")
      .run(progress, book.id, me.id).changes;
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

  // --- the club's roster -------------------------------------------
  const clubMatch = path.match(/^\/clubs\/([A-Za-z0-9_-]+)$/);
  if (req.method === "GET" && clubMatch) {
    const me = member(req);
    if (!me || me.club_id !== clubMatch[1]) return fail(res, 401, "member token required");
    return send(res, 200, groupFor(me));
  }

  return fail(res, 404, "no such endpoint");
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
      `SELECT r.member_id, r.progress, r.rating, m.display_name FROM reader r JOIN member m ON m.id = r.member_id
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
      progress: r.progress,
      rating: r.rating ?? null,
      isYou: r.member_id === me.id,
    })),
  };
}

/// Everything the group screen draws, in one request.
function groupFor(me) {
  sweep(me.club_id);
  const club = db.prepare("SELECT * FROM club WHERE id = ?").get(me.club_id);
  const self = db.prepare("SELECT display_name, role, renames_left, auto_join FROM member WHERE id = ?").get(me.id);
  const members = db
    .prepare("SELECT id, display_name, role, joined_at FROM member WHERE club_id = ? ORDER BY joined_at")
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
      isYou: m.id === me.id,
    })),
    books: books.filter((b) => b.status === "open"),
    finished: books.filter((b) => b.status === "finished"),
    // Across every book, for the badge on the group's row.
    unread: books.reduce((n, b) => n + b.unread, 0),
  };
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
      `SELECT c.id, c.body, c.created_at, c.edited_at, c.member_id, m.display_name
       FROM comment c LEFT JOIN member m ON m.id = c.member_id
       WHERE c.thread_id = ? ORDER BY c.created_at`
    )
    .all(threadID);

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

  // After the listen, so a slow first snapshot cannot delay the port
  // coming up and fail the health check.
  startBackups(db, {
    dir: BACKUP_DIR,
    keep: BACKUP_KEEP,
    intervalHours: BACKUP_INTERVAL_HOURS,
  });
});
