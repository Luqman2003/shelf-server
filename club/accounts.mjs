// Shelf — accounts: one login per person on this server.
//
// Before this there was one credential, the admin's, and everyone in
// the house used it. That works until you want to take someone's
// access away, or let them in without handing over the key to every
// admin page on the box.
//
// What an account is NOT: a library. Your shelf lives on your phone, and
// the server's books are shared by everyone. An account is who you are
// when you knock, and what two things are kept under: a backup of your
// profile, and where you left off in the books you read from here. See
// the profile and place tables in server.mjs.
//
// It is also not linked to book clubs. A club member is a display name
// and a token per club, and nothing ties two of them together — see the
// member table in server.mjs. Clubs take outsiders who will never have
// a login here, so the two stay apart on purpose.
//
// How the rest of the stack uses this: Caddy asks `/auth` on a listener
// of its own before proxying anything, and swaps the person's own
// credential for the admin one on the way through. The catalog and the
// fetchers only know that one credential, and do not need to know more.

import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

// Paths under /accounts. An admin removing an account called "me"
// would remove their own.
const RESERVED = new Set(["me", "requests"]);

// Read off a screen and typed now and then, so no O/0 and no I/l/1.
const PASSWORD_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

/// Paths of the catalog that someone who is not an admin may use: the
/// feed, and what the feed links to. Everything else OPDShelf serves —
/// its web admin, its upload and delete API, KOReader sync — would act
/// with the admin's credential once Caddy has swapped it in, so it is
/// closed to them rather than trusted to be harmless.
const CATALOG_PATHS = [
  /^\/$/,
  /^\/opds(\/|$)/,
  /^\/(download|cover|thumb|page|static)\//,
  /^\/healthz$/,
  /^\/favicon\.ico$/,
];

export function catalogPathAllowed(uri) {
  let path = "/";
  try {
    path = new URL(uri || "/", "http://localhost").pathname;
  } catch {
    return false;
  }
  return CATALOG_PATHS.some((pattern) => pattern.test(path));
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

function newPassword(length = 20) {
  const bytes = randomBytes(length);
  let out = "";
  for (const b of bytes) out += PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length];
  return out;
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

function checkPassword(password, stored) {
  const [kind, salt, key] = String(stored).split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

/// `user:password` out of a Basic header, or null.
export function basicCredentials(header) {
  if (!header || !header.startsWith("Basic ")) return null;
  const text = Buffer.from(header.slice(6), "base64").toString("utf8");
  const cut = text.indexOf(":");
  if (cut < 0) return null;
  return { user: text.slice(0, cut), password: text.slice(cut + 1) };
}

/// Where a request came from, as Caddy reports it.
export function clientAddress(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket?.remoteAddress || "unknown";
}

export function createAccounts(db, { adminUser, adminPassword }) {
  db.exec(`
    -- One row per person who can sign in, other than the admin, whose
    -- credential is the one in .env and is never stored here. Nothing
    -- else references this table: not clubs, not members, not books.
    CREATE TABLE IF NOT EXISTS account (
      name        TEXT PRIMARY KEY,
      pass_hash   TEXT NOT NULL,
      role        TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
  `);

  db.exec(`
    -- Someone asking for a login, from the app, before they have one.
    -- The phone makes up its own password and sends it here; only its
    -- hash is kept, and approving moves that hash into account. So no
    -- password is ever stored readable or handed back over the wire.
    CREATE TABLE IF NOT EXISTS access_request (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      pass_hash   TEXT NOT NULL,
      status      TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      decided_at  INTEGER
    );
  `);

  // Asking is open to anyone who can reach the server, which behind
  // `tailscale serve` all looks like one address. So there is no
  // per-address limit to lean on: instead, only so many can wait at
  // once, and an unanswered one goes away on its own.
  const WAITING_MAX = 20;
  const WAITING_MS = 7 * 24 * 60 * 60 * 1000;
  // An answered one is kept a while so the phone that asked can find
  // out, even if it was off when the admin said yes.
  const ANSWERED_MS = 7 * 24 * 60 * 60 * 1000;

  // Every request a phone makes — each page of a chapter, each cover —
  // passes through `login`, and scrypt is deliberately slow. A signed-in
  // credential is remembered by its hash for a few minutes, and the
  // memory is dropped the moment any account changes.
  const remembered = new Map();
  const REMEMBER_MS = 10 * 60 * 1000;

  // Guessing is limited by *distinct* wrong credentials per address, not
  // by failed requests: a phone holding a stale password makes dozens of
  // identical failed requests a second, and locking it out for that
  // would punish the person who just had their password reset.
  const wrong = new Map();
  const WRONG_WINDOW_MS = 10 * 60 * 1000;
  const WRONG_MAX = 10;

  function throttled(address) {
    const cutoff = Date.now() - WRONG_WINDOW_MS;
    const seen = wrong.get(address);
    if (!seen) return false;
    for (const [key, at] of seen) if (at < cutoff) seen.delete(key);
    if (!seen.size) wrong.delete(address);
    return seen.size >= WRONG_MAX;
  }

  function noteWrong(address, key) {
    if (!wrong.has(address)) wrong.set(address, new Map());
    wrong.get(address).set(key, Date.now());
  }

  function forget() {
    remembered.clear();
  }

  const admin = () => ({ name: adminUser, role: "admin", builtin: true });

  /// Who this request is, from its Basic header.
  ///
  /// `{ account }` when the credential is good, `{ throttled: true }`
  /// when this address has been guessing, and `{}` otherwise.
  function login(req) {
    const header = req.headers.authorization || "";
    const credentials = basicCredentials(header);
    if (!credentials) return {};

    const key = createHash("sha256").update(header).digest("hex");
    const hit = remembered.get(key);
    if (hit && hit.until > Date.now()) return { account: hit.account };

    const address = clientAddress(req);
    if (throttled(address)) return { throttled: true };

    let account = null;
    if (adminPassword && sameSecret(credentials.user, adminUser)) {
      if (sameSecret(credentials.password, adminPassword)) account = admin();
    } else {
      const row = db
        .prepare("SELECT name, pass_hash, role FROM account WHERE name = ?")
        .get(credentials.user.toLowerCase());
      if (row && checkPassword(credentials.password, row.pass_hash)) {
        account = { name: row.name, role: row.role, builtin: false };
      }
    }

    if (!account) {
      noteWrong(address, key);
      return {};
    }
    remembered.set(key, { account, until: Date.now() + REMEMBER_MS });
    return { account };
  }

  function list() {
    const rows = db
      .prepare("SELECT name, role, created_at FROM account ORDER BY created_at")
      .all();
    return [
      { name: adminUser, role: "admin", builtin: true, createdAt: null },
      ...rows.map((r) => ({ name: r.name, role: r.role, builtin: false, createdAt: r.created_at })),
    ];
  }

  /// Makes an account and returns its password, which is not kept.
  function create(rawName, role = "user") {
    const name = String(rawName ?? "").trim().toLowerCase();
    if (!NAME.test(name)) {
      return { error: "a name is 1–32 lowercase letters, digits, dots, dashes or underscores" };
    }
    if (name === String(adminUser).toLowerCase()) return { error: "that name is the admin's" };
    if (RESERVED.has(name)) return { error: "that name is taken", status: 409 };
    if (role !== "user" && role !== "admin") return { error: "role is user or admin" };
    if (db.prepare("SELECT 1 FROM account WHERE name = ?").get(name)) {
      return { error: "there is already an account with that name", status: 409 };
    }
    const password = newPassword();
    db.prepare("INSERT INTO account (name, pass_hash, role, created_at) VALUES (?, ?, ?, ?)")
      .run(name, hashPassword(password), role, Date.now());
    forget();
    return { account: { name, role, builtin: false }, password };
  }

  function resetPassword(name) {
    const row = db.prepare("SELECT name, role FROM account WHERE name = ?").get(name);
    if (!row) return { error: "no such account", status: 404 };
    const password = newPassword();
    db.prepare("UPDATE account SET pass_hash = ? WHERE name = ?").run(hashPassword(password), name);
    forget();
    return { account: { name: row.name, role: row.role, builtin: false }, password };
  }

  function remove(name) {
    const result = db.prepare("DELETE FROM account WHERE name = ?").run(name);
    // The answered request would otherwise keep their name for the rest
    // of its week, after they were told it is gone.
    db.prepare("DELETE FROM access_request WHERE name = ? AND status != 'pending'").run(name);
    forget();
    return result.changes > 0;
  }

  function prune() {
    const now = Date.now();
    db.prepare("DELETE FROM access_request WHERE status = 'pending' AND created_at < ?").run(now - WAITING_MS);
    db.prepare("DELETE FROM access_request WHERE status != 'pending' AND decided_at < ?").run(now - ANSWERED_MS);
  }

  function nameProblem(name) {
    if (!NAME.test(name)) {
      return { error: "a name is 1–32 lowercase letters, digits, dots, dashes or underscores" };
    }
    if (name === String(adminUser).toLowerCase() || RESERVED.has(name)) return { error: "that name is taken", status: 409 };
    if (db.prepare("SELECT 1 FROM account WHERE name = ?").get(name)) {
      return { error: "that name is taken", status: 409 };
    }
    return null;
  }

  /// Someone without a login asks for one, with a password their phone
  /// made up. Nothing changes for them until the admin approves it.
  function requestAccess(rawName, password) {
    prune();
    const name = String(rawName ?? "").trim().toLowerCase();
    const problem = nameProblem(name);
    if (problem) return problem;
    if (typeof password !== "string" || password.length < 16 || password.length > 128) {
      return { error: "the app sends a password of 16 to 128 characters" };
    }
    if (db.prepare("SELECT 1 FROM access_request WHERE name = ? AND status = 'pending'").get(name)) {
      return { error: "someone has already asked for that name", status: 409 };
    }
    // Checked before hashing, so a flood costs a count and not scrypt.
    const waiting = db.prepare("SELECT COUNT(*) AS n FROM access_request WHERE status = 'pending'").get().n;
    if (waiting >= WAITING_MAX) {
      return { error: "too many people are waiting already; ask the server's admin", status: 429 };
    }
    const id = randomBytes(16).toString("hex");
    db.prepare(
      "INSERT INTO access_request (id, name, pass_hash, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
    ).run(id, name, hashPassword(password), Date.now());
    return { request: { id, name, status: "pending" } };
  }

  /// Where a request stands, for the phone that made it. The id is the
  /// only thing that finds it, and it is 128 random bits.
  function requestStatus(id) {
    prune();
    const row = db.prepare("SELECT name, status FROM access_request WHERE id = ?").get(String(id));
    return row ? { name: row.name, status: row.status } : null;
  }

  function waiting() {
    prune();
    return db
      .prepare("SELECT id, name, created_at FROM access_request WHERE status = 'pending' ORDER BY created_at")
      .all()
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at }));
  }

  function approve(id) {
    prune();
    const row = db.prepare("SELECT name, pass_hash FROM access_request WHERE id = ? AND status = 'pending'").get(String(id));
    if (!row) return { error: "no such request waiting", status: 404 };
    // The name was free when they asked; the admin may have used it since.
    const problem = nameProblem(row.name);
    if (problem) return problem;
    db.prepare("INSERT INTO account (name, pass_hash, role, created_at) VALUES (?, ?, 'user', ?)")
      .run(row.name, row.pass_hash, Date.now());
    db.prepare("UPDATE access_request SET status = 'approved', decided_at = ?, pass_hash = '' WHERE id = ?")
      .run(Date.now(), String(id));
    forget();
    return { account: { name: row.name, role: "user", builtin: false } };
  }

  function deny(id) {
    prune();
    const result = db
      .prepare("UPDATE access_request SET status = 'denied', decided_at = ?, pass_hash = '' WHERE id = ? AND status = 'pending'")
      .run(Date.now(), String(id));
    return result.changes > 0;
  }

  /// The credential every upstream knows, for Caddy to put on the
  /// request in place of the person's own.
  function upstreamHeader() {
    if (!adminPassword) return null;
    return "Basic " + Buffer.from(`${adminUser}:${adminPassword}`).toString("base64");
  }

  return {
    login, list, create, resetPassword, remove, upstreamHeader, adminUser,
    requestAccess, requestStatus, waiting, approve, deny,
  };
}
