#!/usr/bin/env node
//
// Shelf — discover shim.
//
// OPDShelf serves the books that already exist. This serves the step
// before that: searching the ~374 LNReader plugin sources for a novel
// nobody has pulled yet, and adding it to the pipeline.
//
// It is deliberately small and has no dependencies. It shells out to
// @lnreader/cli, exactly as sync.sh does, and writes exactly one file —
// library.txt — which sync.sh already treats as the source of truth.
//
//   GET  /healthz
//   GET  /plugins?lang=English
//   POST /search   {q, lang?, plugins?[], all?, limit?}  -> {jobId}
//   GET  /search/:jobId                                  -> partial results
//   POST /follow   {ref}                                 -> {jobId}
//   GET  /jobs/:jobId
//   GET  /library
//
// Search is a job, not a request. A full English search is 221 plugins
// and about three minutes; the shortlist in sources.txt is six and about
// two seconds. Either way results stream in as each plugin answers,
// which is also how Tachiyomi's global search feels.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { basename } from "node:path";
import QRCode from "qrcode";
import { chapterizeDir } from "./chapterize.mjs";
import { stampAll } from "./stamp.mjs";

const PORT = Number(process.env.DISCOVER_PORT || 3001);
const HOST = process.env.DISCOVER_HOST || "127.0.0.1";

// Everything the shim owns hangs off one root, and every path below is
// derived from it. These used to be three independent literals pointing
// at an older layout; the image moved to /data and they did not, which
// is survivable for a path you read and fatal for one you spawn in.
const DATA_DIR = process.env.DATA_DIR || "/data";
const LIBRARY_FILE = process.env.LIBRARY_FILE || `${DATA_DIR}/library.txt`;
const SOURCES_FILE = process.env.SOURCES_FILE || `${DATA_DIR}/sources.txt`;
const BOOKS_DIR = process.env.BOOKS_DIR || `${DATA_DIR}/books`;
const SPLIT = process.env.SPLIT || "";
const USERNAME = process.env.ADMIN_USERNAME || "";
const PASSWORD = process.env.ADMIN_PASSWORD || "";

// How many plugin searches run at once. Each is its own CLI process, so
// this is a memory and politeness limit more than a CPU one.
const CONCURRENCY = Number(process.env.DISCOVER_CONCURRENCY || 8);

/// The origin the phone will use. Same value as OPDShelf's BASE_URL —
/// the catalog and the shim share one host.
const BASE_URL = (process.env.BASE_URL || "").replace(/\/+$/, "");

/// How often to pull new chapters for everything in library.txt.
/// 0 disables it, for anyone who would rather drive it from cron.
const SYNC_INTERVAL_HOURS = Number(process.env.SYNC_INTERVAL_HOURS ?? 24);

// Jobs are in memory. They are cheap, and nothing here is worth a
// database: a restart losing an in-flight search costs the user a retry.
const JOB_TTL_MS = 30 * 60 * 1000;
const jobs = new Map();

// `lnreader` via npx re-resolves the package on every call. If the CLI
// is installed next to this file, call its binary instead.
const CLI = process.env.LNREADER_BIN
  ? [process.env.LNREADER_BIN]
  : ["npx", "-y", "@lnreader/cli@latest"];

// ---------------------------------------------------------------- utils

const PLUGIN_RE = /^[A-Za-z0-9._-]+$/;

function isSafePlugin(id) {
  return typeof id === "string" && id.length <= 64 && PLUGIN_RE.test(id);
}

/// A library.txt line: `plugin:path`, or a bare https URL.
///
/// Everything here reaches a command line, so it is validated rather
/// than escaped. Arguments are passed as an array and never through a
/// shell, so this is belt and braces — but the same string is also
/// appended to library.txt, where a newline would forge a second entry.
function parseRef(ref) {
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\r\n\0]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      return { kind: "url", ref: trimmed, novel: trimmed, plugin: null };
    } catch {
      return null;
    }
  }
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const plugin = trimmed.slice(0, colon);
  const path = trimmed.slice(colon + 1);
  if (!isSafePlugin(plugin) || !path) return null;
  return { kind: "plugin", ref: trimmed, novel: path, plugin };
}

function run(args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const [cmd, ...rest] = [...CLI, ...args];
    const child = spawn(cmd, rest, {
      cwd: DATA_DIR,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      // A runaway source must not become a runaway process.
      if (out.length < 8e6) out += d;
    });
    child.stderr.on("data", (d) => {
      if (err.length < 2e5) err += d;
    });
    child.on("error", (e) => {
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, out, err: String(e) });
    });
    child.on("close", (code) => {
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

// ------------------------------------------------------------- ranking

function normalize(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/// How well a result title answers the query, 0..1.
///
/// This matters more than it sounds. "mushoku tensei" matches 21 sources,
/// but most of what comes back is fan fiction — "Reincarnated as a Beast
/// Race", "Genderbent", "Redundancy". Ranking by how much of the title
/// the query actually accounts for pushes the real series to the top and
/// the spin-offs down, because a spin-off's title has extra words the
/// query never asked for.
function score(query, name) {
  const q = normalize(query);
  const n = normalize(name);
  if (!q || !n) return 0;
  if (n === q) return 1;

  const qt = q.split(" ");
  const nt = n.split(" ");
  const matched = qt.filter((t) => nt.includes(t)).length;
  if (matched === 0) return 0;

  const coverage = matched / qt.length; // how much of the query is present
  const focus = matched / nt.length; // how much of the title is the query
  let s = 0.65 * coverage + 0.35 * focus;
  if (n.startsWith(q)) s += 0.1;
  return Math.min(s, 0.99);
}

// --------------------------------------------------------------- jobs

function newJob(type, extra = {}) {
  const id = randomUUID();
  const job = {
    id,
    type,
    state: "running",
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    log: [],
    ...extra,
  };
  jobs.set(id, job);
  return job;
}

function note(job, line) {
  job.log.push(line);
  if (job.log.length > 400) job.log.shift();
}

setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
  }
}, 60_000).unref();

// ------------------------------------------------------------- sources

async function readLines(file) {
  try {
    const text = await readFile(file, "utf8");
    return text
      .split("\n")
      .map((l) => l.replace(/#.*$/, "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

let pluginCache = { at: 0, byLang: new Map() };

async function listPlugins(lang) {
  const key = lang || "*";
  const fresh = Date.now() - pluginCache.at < 60 * 60 * 1000;
  if (fresh && pluginCache.byLang.has(key)) return pluginCache.byLang.get(key);

  const args = ["plugins", "list", "--json"];
  if (lang) args.push("--lang", lang);
  const { code, out, err } = await run(args, { timeoutMs: 120_000 });
  if (code !== 0) {
    console.error(`plugins list failed (exit ${code}): ${err.trim().slice(0, 300)}`);
  }
  let list = [];
  try {
    const parsed = JSON.parse(out);
    const arr = Array.isArray(parsed) ? parsed : parsed.plugins || [];
    list = arr
      .map((p) =>
        typeof p === "string"
          ? { id: p, name: p, lang: lang || null, site: null, icon: null }
          : {
              id: p.id || p.name,
              name: p.name || p.id,
              lang: p.lang || null,
              site: p.site || null,
              icon: p.iconUrl || null,
            }
      )
      .filter((p) => isSafePlugin(p.id));
  } catch {
    list = [];
  }
  // Only a real answer is worth keeping. An empty list is never a
  // legitimate steady state — there are hundreds of plugins — so it
  // means the CLI failed, and caching that turned one bad call into an
  // hour of a Discover tab that looked like it had no sources at all.
  if (list.length === 0) return list;

  if (!fresh) pluginCache = { at: Date.now(), byLang: new Map() };
  pluginCache.byLang.set(key, list);
  return list;
}

/// id -> display name, so a result can say "Atsumaru" rather than
/// "atsumaru". Best effort: an unknown id falls back to itself.
async function pluginNames(lang) {
  const map = new Map();
  for (const p of await listPlugins(lang)) map.set(p.id, p.name);
  return map;
}

/// Which plugins a search should cover.
///
/// Explicit list wins. Otherwise the shortlist in sources.txt, which is
/// the fast path and what the app asks for by default. `all` falls back
/// to every plugin for the language, which is thorough and slow.
async function resolvePlugins({ plugins, all, lang }) {
  if (Array.isArray(plugins) && plugins.length) {
    const safe = plugins.filter(isSafePlugin);
    if (safe.length) return { ids: safe, scope: "explicit" };
  }
  if (!all) {
    const shortlist = (await readLines(SOURCES_FILE)).filter(isSafePlugin);
    if (shortlist.length) return { ids: shortlist, scope: "shortlist" };
  }
  return { ids: (await listPlugins(lang)).map((p) => p.id), scope: "all" };
}

// -------------------------------------------------------------- search

async function runSearch(job, { q, lang, ids, limit }) {
  job.total = ids.length;
  job.searched = 0;
  job.failed = 0;
  job.results = [];

  // Cached after the first call, so this costs nothing on the hot path.
  const names = await pluginNames(lang).catch(() => new Map());

  const queue = [...ids];
  const worker = async () => {
    for (;;) {
      const plugin = queue.shift();
      if (!plugin) return;
      const args = ["search", q, "-p", plugin, "--limit", String(limit), "--json", "--no-interactive"];
      if (lang) args.push("--lang", lang);
      const { out } = await run(args, { timeoutMs: 90_000 });

      let entries = [];
      let failed = false;
      try {
        const parsed = JSON.parse(out);
        for (const block of Array.isArray(parsed) ? parsed : []) {
          if (block.error) failed = true;
          for (const r of block.results || []) {
            if (!r?.name || !r?.path) continue;
            const id = block.plugin || plugin;
            entries.push({
              plugin: id,
              source: names.get(id) || id,
              name: String(r.name),
              path: String(r.path),
              cover: r.cover ? String(r.cover) : null,
              ref: `${id}:${r.path}`,
              score: Number(score(q, r.name).toFixed(3)),
            });
          }
        }
      } catch {
        failed = true;
      }

      // Results land as each plugin answers, so a client polling this
      // job sees the list fill in rather than waiting for the slowest
      // source.
      if (entries.length) {
        job.results.push(...entries);
        job.results.sort((a, b) => b.score - a.score);
        if (job.results.length > 300) job.results.length = 300;
      }
      if (failed) job.failed += 1;
      job.searched += 1;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker)
  );
}

// -------------------------------------------------------------- follow

async function runFollow(job, parsed) {
  const existing = await readLines(LIBRARY_FILE);
  if (existing.includes(parsed.ref)) {
    job.alreadyInLibrary = true;
    note(job, `already in library.txt: ${parsed.ref}`);
  } else {
    await appendFile(LIBRARY_FILE, `${parsed.ref}\n`, "utf8");
    note(job, `added to library.txt: ${parsed.ref}`);
  }

  // Its own directory, named after the ref. Two sources carrying the
  // same novel produce the same filename, and sharing a directory means
  // they overwrite each other on every sync with no sign that anything
  // happened — which is how this library ended up with one Classroom of
  // the Elite file that two different sources both claimed.
  const slug = parsed.ref.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const args = ["follow", parsed.novel, "--out", `${BOOKS_DIR}/${slug}`];
  if (parsed.plugin) args.push("-p", parsed.plugin);
  if (SPLIT) args.push("--split", SPLIT);

  note(job, `lnreader follow ${parsed.novel}`);
  // Scraping a whole novel is slow and image-heavy; an hour is generous
  // rather than optimistic.
  const { code, out, err } = await run(args, { timeoutMs: 60 * 60 * 1000 });
  const lines = (out + "\n" + err).split("\n");
  for (const line of lines) {
    const t = line.trim();
    if (t) note(job, t);
  }

  // lnreader exits non-zero if *any* chapter failed, even when it went on
  // to build the EPUB and said so — "1 of 2 new chapters delivered; 1
  // failed and will be retried next update". That is a normal state for
  // scraped sources, not a failure: the book is on the shelf and the
  // missing chapters arrive on the next sync. Treating it as an error
  // would have people retry a download that already worked.
  //
  // So the exit code decides nothing on its own. A written EPUB does.
  for (const line of lines) {
    const m = line.match(/Wrote\s+(.+\.epub)\s*(?:\(|$)/);
    if (m) job.files.push(m[1].trim());
  }
  const failures = lines.filter((l) => /\bfailed\b/i.test(l)).map((l) => l.trim());

  // Exit 0 is success, full stop — including the common case where the
  // novel was already up to date, so lnreader had nothing to fetch and
  // wrote no new EPUB. An earlier version treated "no file written" as
  // failure and reported a successful no-op as
  // "exited 0 and wrote nothing", which is nonsense on its face.
  if (code === 0) {
    if (failures.length) {
      job.partial = true;
      job.warning = failures[failures.length - 1];
    }
    await splitVolumes(job);
    return;
  }

  // Non-zero: a written EPUB still means the book is usable and the rest
  // will be retried by the next sync.
  if (job.files.length) {
    job.partial = true;
    job.warning =
      failures[failures.length - 1] ||
      `lnreader exited ${code}, but the EPUB was written`;
    await splitVolumes(job);
    return;
  }
  throw new Error(
    failures[failures.length - 1] || `lnreader follow exited ${code} and wrote nothing`
  );
}

// ------------------------------------------------------ chapter splitting

/// Cuts volume-sized resources into one per chapter, in place.
///
/// Some sources publish a whole volume as a single "chapter", so the
/// EPUB arrives with one spine file and one table-of-contents entry per
/// volume — the real chapters sitting inside as headings nothing can
/// link to. This rewrites those books so the contents list and the
/// reader's chapter labels work the way they do for a source that
/// publishes per chapter.
///
/// Never fatal. A book that cannot be rewritten is still the book the
/// CLI just delivered, and refusing to report a successful download
/// over a navigation nicety would be the wrong trade.
async function splitVolumes(job) {
  try {
    const done = await chapterizeDir(BOOKS_DIR);
    for (const r of done) {
      note(job, `split ${basename(r.path)}: ${r.resources} volume(s) -> ${r.chapters} chapters`);
    }
  } catch (error) {
    note(job, `chapterize skipped: ${error.message}`);
  }

  // After the split, because that rewrites the package document too and
  // a book should not be stamped twice in one pass.
  try {
    const stamped = await stampAll({ bin: process.env.LNREADER_BIN });
    for (const r of stamped) {
      note(job, `stamped ${basename(r.path)}: ${r.ref}`);
    }
  } catch (error) {
    note(job, `stamp skipped: ${error.message}`);
  }
}

// ---------------------------------------------------------- nightly sync

let lastSync = null;

/// Pull new chapters for everything in library.txt.
///
/// This used to be a systemd timer, which meant the server could not be
/// described as "one compose file". Running it in-process costs a
/// `setInterval` and removes a whole install step.
async function syncAll() {
    // A sync and a follow both drive lnreader against the same library
    // file; running them together is asking for a corrupted read.
    const busy = [...jobs.values()].some(
        (j) => j.state === "running" && (j.type === "follow" || j.type === "sync")
    );
    if (busy) {
        console.log("sync skipped: a download is already running");
        return;
    }
    const job = newJob("sync", { files: [], partial: false, warning: null });
    lastSync = job;
    note(job, "lnreader update --all");
    const { code, out, err } = await run(
        ["update", "--all", "--out", BOOKS_DIR],
        { timeoutMs: 6 * 60 * 60 * 1000 }
    );
    for (const line of (out + "\n" + err).split("\n")) {
        const t = line.trim();
        if (t) note(job, t);
    }
    if (code === 0) await splitVolumes(job);
    job.state = code === 0 ? "done" : "error";
    job.error = code === 0 ? null : `lnreader update exited ${code}`;
    job.finishedAt = Date.now();
    console.log(`sync finished: ${job.state}`);
}

if (SYNC_INTERVAL_HOURS > 0) {
    const ms = SYNC_INTERVAL_HOURS * 60 * 60 * 1000;
    // Not on boot: a server that restarts a few times should not kick
    // off a full scrape each time.
    setInterval(() => {
        syncAll().catch((e) => console.error("sync failed:", e));
    }, ms).unref?.();
    console.log(`sync every ${SYNC_INTERVAL_HOURS}h`);
}

// --------------------------------------------------------- setup page

/// Everything the app needs to add this server as a source, in one URL.
///
/// Scanning this with the iPhone's own Camera app opens Shelf and fills
/// the source in — no typing a Tailscale hostname and a 24-character
/// password on a phone keyboard, which is where setup actually hurts.
function pairingURL(host) {
    const origin = BASE_URL || `http://${host}`;
    const params = new URLSearchParams({ url: origin + "/" });
    if (USERNAME) params.set("u", USERNAME);
    if (PASSWORD) params.set("p", PASSWORD);
    return `shelf://add-source?${params}`;
}

async function setupPage(host) {
    const link = pairingURL(host);
    const svg = await QRCode.toString(link, {
        type: "svg",
        margin: 1,
        errorCorrectionLevel: "M",
    });
    const origin = BASE_URL || `http://${host}`;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Add this catalog to Shelf</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 -apple-system, system-ui, sans-serif;
         margin: 0; display: grid; place-items: center; min-height: 100vh;
         background: Canvas; color: CanvasText; }
  main { max-width: 32rem; padding: 2rem 1.25rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
  p { margin: .5rem 0; }
  .muted { opacity: .65; font-size: .9rem; }
  .qr { background: #fff; padding: 12px; border-radius: 12px;
        width: 220px; margin: 1.5rem 0; }
  .qr svg { display: block; width: 100%; height: auto; }
  code { font-family: ui-monospace, monospace; font-size: .85rem;
         background: color-mix(in srgb, CanvasText 10%, transparent);
         padding: .15em .4em; border-radius: 4px; overflow-wrap: anywhere; }
  ol { padding-left: 1.2rem; }
</style></head>
<body><main>
  <h1>Add this catalog to Shelf</h1>
  <p class="muted">Point your iPhone's Camera at the code. It opens Shelf
  with this server already filled in.</p>
  <div class="qr">${svg}</div>
  <p class="muted">No camera handy? Open this link on the phone:</p>
  <p><code>${link.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code></p>
  <h2 style="font-size:1rem;margin-top:2rem">Or type it in</h2>
  <ol class="muted">
    <li>Catalog URL: <code>${origin}/</code></li>
    <li>Username: <code>${USERNAME || "(none)"}</code></li>
    <li>Password: the one you signed in with</li>
  </ol>
</main></body></html>`;
}

// ---------------------------------------------------------------- http

function authorized(req) {
  if (!USERNAME && !PASSWORD) return true; // unauthenticated by config
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  let decoded;
  try {
    decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  } catch {
    return false;
  }
  const expected = `${USERNAME}:${PASSWORD}`;
  const a = Buffer.from(decoded);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function send(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > limit) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function publicJob(job) {
  const base = {
    jobId: job.id,
    type: job.type,
    state: job.state,
    error: job.error,
  };
  if (job.type === "search") {
    return {
      ...base,
      query: job.query,
      scope: job.scope,
      searched: job.searched,
      total: job.total,
      failed: job.failed,
      results: job.results,
    };
  }
  return {
    ...base,
    ref: job.ref,
    alreadyInLibrary: !!job.alreadyInLibrary,
    // `partial` means the book is usable but incomplete: some chapters
    // failed and the next sync will retry them. The app should say so
    // rather than treating it as success or failure.
    partial: !!job.partial,
    warning: job.warning || null,
    files: job.files || [],
    log: job.log,
  };
}

const server = createServer(async (req, res) => {
  // Tailscale Serve mounts this under /discover and strips the prefix,
  // but tolerate it so the service behaves the same when hit directly.
  let pathname;
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    return send(res, 400, { error: "bad request" });
  }
  if (pathname.startsWith("/discover")) pathname = pathname.slice(9) || "/";
  const url = new URL(req.url, "http://localhost");

  if (pathname === "/healthz") return send(res, 200, { ok: true });

  if (!authorized(req)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="Shelf discover"' });
    return res.end();
  }

  try {
    if (req.method === "GET" && pathname === "/plugins") {
      const lang = url.searchParams.get("lang") || "";
      const list = await listPlugins(lang);
      const shortlist = await readLines(SOURCES_FILE);
      return send(res, 200, {
        lang: lang || null,
        count: list.length,
        shortlist,
        plugins: list,
      });
    }

    if (req.method === "GET" && pathname === "/setup") {
        const html = await setupPage(req.headers.host || "localhost:3000");
        res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
        });
        return res.end(html);
    }

    if (req.method === "GET" && pathname === "/sync") {
        // Kick a sync by hand; the page shows what the last one did.
        syncAll().catch(() => {});
        return send(res, 202, { started: true });
    }

    if (req.method === "GET" && pathname === "/library") {
      return send(res, 200, { entries: await readLines(LIBRARY_FILE) });
    }

    if (req.method === "POST" && pathname === "/search") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const q = String(body.q || "").trim();
      if (!q) return send(res, 400, { error: "q is required" });
      const lang = body.lang ? String(body.lang) : "English";
      const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 20);
      const { ids, scope } = await resolvePlugins({
        plugins: body.plugins,
        all: !!body.all,
        lang,
      });
      if (!ids.length) return send(res, 503, { error: "no plugins available" });

      const job = newJob("search", { query: q, scope, results: [], total: ids.length, searched: 0, failed: 0 });
      runSearch(job, { q, lang, ids, limit })
        .then(() => {
          job.state = "done";
          job.finishedAt = Date.now();
        })
        .catch((e) => {
          job.state = "error";
          job.error = String(e.message || e);
          job.finishedAt = Date.now();
        });
      return send(res, 202, publicJob(job));
    }

    if (req.method === "POST" && pathname === "/follow") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const parsed = parseRef(body.ref);
      if (!parsed) return send(res, 400, { error: "ref must be 'plugin:path' or an http(s) URL" });

      const job = newJob("follow", { ref: parsed.ref, files: [], partial: false, warning: null });
      runFollow(job, parsed)
        .then(() => {
          job.state = "done";
          job.finishedAt = Date.now();
        })
        .catch((e) => {
          job.state = "error";
          job.error = String(e.message || e);
          job.finishedAt = Date.now();
        });
      return send(res, 202, publicJob(job));
    }

    const jobMatch = pathname.match(/^\/(search|jobs)\/([0-9a-f-]{36})$/);
    if (req.method === "GET" && jobMatch) {
      const job = jobs.get(jobMatch[2]);
      if (!job) return send(res, 404, { error: "no such job" });
      return send(res, 200, publicJob(job));
    }

    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 500, { error: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`discover shim on http://${HOST}:${PORT}`);
  console.log(`  data:    ${DATA_DIR}`);
  console.log(`  library: ${LIBRARY_FILE}`);
  console.log(`  books:   ${BOOKS_DIR}`);
  console.log(`  sources: ${SOURCES_FILE}`);
  console.log(`  auth:    ${USERNAME ? "basic" : "NONE"}`);
});
