#!/usr/bin/env node
// Shelf — the driver service.
//
// One stable HTTP contract over however many servers you point it at.
// The app asks this for a search, a series, a chapter's pages; this
// works out which driver answers and translates. Nothing above this
// line knows the word Suwayomi, and nothing below it knows what a
// phone is.
//
// Adding support for another server family is one file in `drivers/`
// and one line in the list below. Nothing else changes — not this
// file, not the app, not the catalog.
//
// Sources and their credentials live in `data/drivers.json`, written
// 0600. See `contract.mjs` for what that costs and why it is still
// the right trade.

import { createServer } from "node:http";
import { readFile, writeFile, chmod } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";

import { CAPABILITIES, DriverError } from "./contract.mjs";
import { suwayomi } from "./suwayomi.mjs";
import { komga } from "./komga.mjs";

/// Order matters only for probing: the first driver to recognise a
/// server gets it.
const DRIVERS = [suwayomi, komga];

const PORT = Number(process.env.DRIVERS_PORT || 3003);
const HOST = process.env.DRIVERS_HOST || "0.0.0.0";
const CONFIG = process.env.DRIVERS_FILE || `${process.env.DATA_DIR || "/data"}/drivers.json`;

const ADMIN_USER = process.env.ADMIN_USERNAME || "shelf";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";

// ----------------------------------------------------------- sources

/// What we are pointed at, and what each one turned out to be.
///
/// Probing costs a request per source, so the answer is remembered.
/// It is re-probed when a source is added or edited, never on a timer:
/// a server does not change species while you are looking at it.
let sources = [];
const resolved = new Map(); // id -> driver

async function load() {
  try {
    const raw = await readFile(CONFIG, "utf8");
    sources = JSON.parse(raw);
    if (!Array.isArray(sources)) sources = [];
  } catch {
    sources = [];
  }
  for (const source of sources) await resolve(source);
}

async function save() {
  await writeFile(CONFIG, JSON.stringify(sources, null, 2), { mode: 0o600 });
  // Written and then tightened: a file created before this ran would
  // keep the umask's permissions, and this one holds other people's
  // passwords.
  await chmod(CONFIG, 0o600).catch(() => {});
}

async function resolve(source) {
  // An explicit `kind` is believed without asking, so a server that is
  // merely slow to start does not get demoted on a bad morning.
  if (source.kind) {
    const named = DRIVERS.find((d) => d.kind === source.kind);
    if (named) { resolved.set(source.id, named); return named; }
  }
  for (const driver of DRIVERS) {
    if (await driver.probe(source)) {
      source.kind = driver.kind;
      resolved.set(source.id, driver);
      return driver;
    }
  }
  resolved.delete(source.id);
  return null;
}

function find(id) {
  const source = sources.find((s) => s.id === id);
  if (!source) throw new DriverError("no such source", 404);
  const driver = resolved.get(id);
  if (!driver) throw new DriverError("no driver recognises that source", 503);
  return { source, driver };
}

/// A source as the app may see it: never the password.
function publicSource(source) {
  const driver = resolved.get(source.id);
  return {
    id: source.id,
    name: source.name,
    baseUrl: source.baseUrl,
    publicUrl: source.publicUrl ?? source.baseUrl,
    kind: driver?.kind ?? null,
    capabilities: driver ? driver.capabilities() : [],
    // How this one is authenticated, as it actually ended up — not
    // what the driver would have preferred. A source whose key could
    // not be minted says "basic", so the app can tell the person that
    // their password is being kept after all.
    auth: source.apiKey ? "apikey" : source.username ? "basic" : "none",
  };
}

// ---------------------------------------------------------- requests

function send(res, status, body) {
  const json = JSON.stringify(body ?? {});
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
  });
  res.end(json);
}

async function readJSON(req, limit = 256 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new DriverError("body too large", 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new DriverError("body is not JSON", 400);
  }
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/// The same credential that fronts the catalog.
///
/// Everything here is behind it, not just the writes: a search reveals
/// what is on somebody's shelves, and the extension list reveals what
/// their server can reach.
function authorised(req) {
  if (!ADMIN_PASSWORD) return false;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  const [user, ...rest] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
  return sameSecret(user, ADMIN_USER) && sameSecret(rest.join(":"), ADMIN_PASSWORD);
}

/// Refuses a route the driver never claimed, so a missing method is a
/// clear 501 rather than a crash.
function require(driver, capability) {
  if (!driver.capabilities().includes(capability)) {
    throw new DriverError(`${driver.kind} cannot ${capability}`, 501);
  }
}

/// Decide what this service ends up holding for a source, and hold as
/// little as possible.
///
/// Three outcomes, driven by what the driver says its family wants:
///
///   "none"    nothing is kept, even if credentials were offered
///   "apikey"  the password is spent on a key and then dropped — it is
///             never written to `drivers.json`, because `save()` only
///             ever runs after this
///   "basic"   the password is kept, which is the old behaviour and
///             still the only option for a server with no keys
///
/// Minting is best effort on purpose. A Komga too old for `/api-keys`,
/// or one that is briefly unreachable, should not turn adding a source
/// into a failure — it should fall back to the password and *say* so,
/// which `publicSource` does by reporting the style that actually
/// happened rather than the one the driver asked for.
async function settleCredentials(source, driver) {
  const style = driver.auth ?? "basic";

  if (style === "none") {
    delete source.username;
    delete source.password;
    return;
  }

  if (style !== "apikey" || !driver.mintKey || !source.password) return;

  try {
    const { key, id } = await driver.mintKey(source, {
      username: source.username,
      password: source.password,
    });
    source.apiKey = key;
    source.apiKeyId = id ?? undefined;
    // The whole point. Nothing below this line has the password, and
    // `save()` has not run yet, so it never reaches the disk.
    delete source.password;
  } catch (error) {
    console.error(`could not mint a key for ${source.name}: ${error.message}`);
  }
}

// ------------------------------------------------------------ routes

async function route(req, res, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && path === "/healthz") {
    return send(res, 200, { ok: true, drivers: DRIVERS.map((d) => d.kind) });
  }

  if (!authorised(req)) return send(res, 401, { error: "credentials required" });

  // --- the sources this server drives -------------------------------
  if (req.method === "GET" && path === "/sources") {
    return send(res, 200, { sources: sources.map(publicSource) });
  }

  if (req.method === "POST" && path === "/sources") {
    const body = await readJSON(req);
    const baseUrl = String(body.baseUrl ?? "").trim();
    if (!/^https?:\/\//.test(baseUrl)) {
      throw new DriverError("baseUrl must be an http(s) URL", 400);
    }

    // How the phone will reach it, which is not always how this
    // service does. Defaults to the same, and `contract.mjs` explains
    // what goes wrong when they differ and nobody said so.
    const publicUrl = String(body.publicUrl ?? "").trim();
    if (publicUrl && !/^https?:\/\//.test(publicUrl)) {
      throw new DriverError("publicUrl must be an http(s) URL", 400);
    }

    const source = {
      id: randomBytes(6).toString("hex"),
      name: String(body.name ?? "").trim() || new URL(baseUrl).host,
      baseUrl,
      publicUrl: publicUrl || undefined,
      username: body.username ? String(body.username) : undefined,
      password: body.password ? String(body.password) : undefined,
      kind: body.kind ? String(body.kind) : undefined,
    };

    const driver = await resolve(source);
    if (!driver) throw new DriverError("no driver recognises that server", 422);

    await settleCredentials(source, driver);

    sources.push(source);
    await save();
    return send(res, 201, { source: publicSource(source) });
  }

  const sourceMatch = path.match(/^\/sources\/([A-Za-z0-9_-]+)$/);
  if (req.method === "DELETE" && sourceMatch) {
    const going = sources.find((s) => s.id === sourceMatch[1]);
    if (!going) throw new DriverError("no such source", 404);

    // Hand the key back before forgetting it. A key that can be taken
    // away is most of why we asked for one instead of keeping the
    // password, and a removal that quietly leaves a live key behind
    // makes the exchange a worse deal than the thing it replaced.
    const driver = resolved.get(going.id);
    let revoked = false;
    if (going.apiKey && driver?.revokeKey) {
      try {
        await driver.revokeKey(going);
        revoked = true;
      } catch (error) {
        // Not fatal: the person asked for this source to be gone, and
        // a server that is down right now must not prevent that. The
        // key stays visible in the driven server for them to delete.
        console.error(`could not revoke key for ${going.id}: ${error.message}`);
      }
    }

    sources = sources.filter((s) => s.id !== going.id);
    resolved.delete(going.id);
    await save();
    return send(res, 200, { removed: true, revoked });
  }

  // --- everything below acts on one source --------------------------
  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== "sources" || parts.length < 3) {
    return send(res, 404, { error: "no such endpoint" });
  }

  const { source, driver } = find(parts[1]);
  const rest = parts.slice(2);

  // /sources/<id>/search?q=
  if (req.method === "GET" && rest[0] === "search" && rest.length === 1) {
    require(driver, "search");
    const query = (url.searchParams.get("q") ?? "").trim();
    if (!query) throw new DriverError("q is required", 400);
    return send(res, 200, { results: await driver.search(source, query) });
  }

  // /sources/<id>/series/<seriesId>...
  if (rest[0] === "series" && rest.length >= 2) {
    const seriesID = decodeURIComponent(rest[1]);

    if (req.method === "GET" && rest.length === 2) {
      require(driver, "series");
      return send(res, 200, { series: await driver.series(source, seriesID) });
    }

    if (req.method === "GET" && rest[2] === "chapters" && rest.length === 3) {
      require(driver, "chapters");
      let chapters = await driver.chapters(source, seriesID);

      // Nothing there usually means nobody has asked the source yet
      // rather than a series with no chapters. Only a driver that can
      // go and look gets a second chance.
      if (!chapters.length && driver.refresh) {
        await driver.refresh(source, seriesID);
        chapters = await driver.chapters(source, seriesID);
      }
      return send(res, 200, { chapters });
    }

    if (req.method === "POST" && rest[2] === "follow" && rest.length === 3) {
      require(driver, "follow");
      const body = await readJSON(req);
      await driver.setFollowed(source, seriesID, body.follow !== false);
      return send(res, 200, { following: body.follow !== false });
    }

    if (req.method === "POST" && rest[2] === "refresh" && rest.length === 3) {
      if (!driver.refresh) throw new DriverError(`${driver.kind} has nothing to refresh`, 501);
      await driver.refresh(source, seriesID);
      return send(res, 200, { refreshed: true });
    }
  }

  // /sources/<id>/chapters/...
  if (rest[0] === "chapters") {
    if (req.method === "POST" && rest[1] === "download" && rest.length === 2) {
      require(driver, "download");
      const body = await readJSON(req);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      await driver.download(source, ids);
      return send(res, 200, { queued: ids.length });
    }

    if (rest.length >= 2) {
      const chapterID = decodeURIComponent(rest[1]);

      if (req.method === "GET" && rest[2] === "pages" && rest.length === 3) {
        require(driver, "pages");
        return send(res, 200, { pages: await driver.pages(source, chapterID) });
      }

      if (req.method === "POST" && rest[2] === "progress" && rest.length === 3) {
        require(driver, "progress");
        const body = await readJSON(req);
        await driver.setProgress(source, chapterID, {
          page: Number(body.page ?? 0),
          read: Boolean(body.read),
        });
        return send(res, 200, { saved: true });
      }
    }
  }

  // /sources/<id>/extensions...
  if (rest[0] === "extensions") {
    require(driver, "extensions");

    if (req.method === "GET" && rest.length === 1) {
      return send(res, 200, { extensions: await driver.extensions(source) });
    }
    if (req.method === "POST" && rest.length === 1) {
      if (!driver.refreshExtensions) throw new DriverError("not supported", 501);
      await driver.refreshExtensions(source);
      return send(res, 200, { refreshed: true });
    }
    if (req.method === "POST" && rest.length === 2) {
      const body = await readJSON(req);
      await driver.setExtension(source, decodeURIComponent(rest[1]), String(body.action ?? ""));
      return send(res, 200, { ok: true });
    }
  }

  return send(res, 404, { error: "no such endpoint" });
}

// ------------------------------------------------------------ server

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  route(req, res, url).catch((error) => {
    const status = error instanceof DriverError ? error.status : 500;
    // A driver error carries a message worth showing; anything else is
    // ours and gets a shape rather than an echo of what was sent.
    const message = error instanceof DriverError ? error.message : "something went wrong";
    // 501 is an answer, not a fault: a driver that cannot do a thing
    // says so, and that is the capability model working.
    if (status >= 500 && status !== 501) {
      console.error(`${req.method} ${url.pathname}: ${error.message}`);
    }
    if (!res.headersSent) send(res, status, { error: message });
  });
});

await load();

server.listen(PORT, HOST, () => {
  console.log(`driver service on http://${HOST}:${PORT}`);
  console.log(`  drivers: ${DRIVERS.map((d) => d.kind).join(", ")}`);
  console.log(`  sources: ${sources.length} configured, ${resolved.size} recognised`);
  console.log(`  credential: ${ADMIN_PASSWORD ? "set" : "MISSING — everything will 401"}`);
});

export { DRIVERS, CAPABILITIES };
