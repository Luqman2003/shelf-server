#!/usr/bin/env node
// Shelf — checks for the driver service.
//
// Two halves, and the split is deliberate.
//
// The first runs the real service against two **fake upstreams** — a
// pretend Suwayomi speaking GraphQL and a pretend Komga speaking REST.
// That is what makes this runnable anywhere, every time, with no
// manga server and no network: it proves the contract, the probing,
// the capability refusals and the translation, which is where the
// bugs actually live.
//
// The second runs against a real server if you give it one, because a
// fake upstream can only ever confirm what I already believed:
//
//   SUWAYOMI_URL=http://127.0.0.1:4567 node drivers/test.mjs
//
//   node drivers/test.mjs

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ADMIN = { user: "shelf", pass: "test-password-not-a-real-one" };
const basic = "Basic " + Buffer.from(`${ADMIN.user}:${ADMIN.pass}`).toString("base64");

let passed = 0;
let failed = 0;

function check(label, ok, detail = "") {
  if (ok) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

async function call(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: basic, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}

// ------------------------------------------------- the fake upstreams

/// A Suwayomi that knows one series, one chapter and one extension.
function fakeSuwayomi() {
  const seen = { progress: null, followed: null, installed: null };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const q = body.query ?? "";
    const v = body.variables ?? {};

    const reply = (data) => {
      const json = JSON.stringify({ data });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
      res.end(json);
    };

    if (q.includes("FetchSourceMangaInput")) return reply({ __type: { name: "FetchSourceMangaInput" } });
    if (q.includes("sources {")) return reply({ sources: { nodes: [{ id: "77", displayName: "Fake Source (EN)" }] } });
    if (q.includes("fetchSourceManga")) {
      return reply({ fetchSourceManga: { mangas: [
        { id: 1, title: "Jujutsu Kaisen", inLibrary: false, thumbnailUrl: "/api/v1/manga/1/thumbnail" },
      ] } });
    }
    if (q.includes("lastReadChapter")) {
      return reply({ manga: {
        id: 1, title: "Jujutsu Kaisen", author: "Akutami Gege", status: "COMPLETED",
        description: "Yuuji eats a finger.", genre: ["Action", "Horror"],
        thumbnailUrl: "/api/v1/manga/1/thumbnail", unreadCount: 2,
        source: { displayName: "Fake Source (EN)" }, lastReadChapter: { name: "Chapter 1" },
      } });
    }
    if (q.includes("chapters { nodes")) {
      return reply({ manga: { chapters: { nodes: [
        { id: 55, sourceOrder: 1, name: "Chapter 1", chapterNumber: 1, scanlator: "Someone",
          uploadDate: "1700000000000", pageCount: -1, isRead: false, isDownloaded: false, lastPageRead: 0 },
        { id: 56, sourceOrder: 2, name: "Chapter 2", chapterNumber: 2, scanlator: null,
          uploadDate: 1700086400000, pageCount: 26, isRead: true, isDownloaded: true, lastPageRead: 25 },
      ] } } });
    }
    if (q.includes("fetchChapterPages")) {
      return reply({ fetchChapterPages: {
        pages: ["/api/v1/manga/1/chapter/1/page/0", "/api/v1/manga/1/chapter/1/page/1"],
        chapter: { id: v.id, pageCount: 2 },
      } });
    }
    if (q.includes("updateChapter")) { seen.progress = v; return reply({ updateChapter: { chapter: { id: v.id } } }); }
    if (q.includes("updateManga")) { seen.followed = v; return reply({ updateManga: { manga: { id: v.id, inLibrary: v.v } } }); }
    if (q.includes("enqueueChapterDownloads")) return reply({ enqueueChapterDownloads: { clientMutationId: null } });
    if (q.includes("extensions {")) {
      return reply({ extensions: { nodes: [
        { pkgName: "x.y.mangadex", name: "MangaDex", lang: "all", versionName: "1.6.5",
          isInstalled: false, hasUpdate: false, isObsolete: false, iconUrl: "/icon.png" },
      ] } });
    }
    if (q.includes("updateExtension")) { seen.installed = v; return reply({ updateExtension: { extension: { pkgName: v.id, isInstalled: true, hasUpdate: false } } }); }
    if (q.includes("fetchMangaAndChapters")) return reply({ fetchMangaAndChapters: { manga: { id: v.id } } });

    reply({});
  });

  return { server, seen };
}

/// A Komga that knows one series and two books.
function fakeKomga({ canMintKeys = true } = {}) {
  // `keys` is what the real Komga would show the person under their
  // account; `sawKey` records whether the service actually used one
  // afterwards, which is the difference between minting a key and
  // minting a key and then ignoring it.
  const seen = { progress: null, keys: [], sawKey: null, sawBasic: null, minted: 0 };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const c of req) chunks.push(c);

    const reply = (data, status = 200) => {
      const json = JSON.stringify(data);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
      res.end(json);
    };

    // Which credential arrived, remembered for every request so a
    // check can ask what the service has been using since.
    if (req.headers["x-api-key"]) seen.sawKey = req.headers["x-api-key"];
    if (req.headers.authorization?.startsWith("Basic ")) seen.sawBasic = req.headers.authorization;

    if (url.pathname === "/api/v2/users/me/api-keys") {
      if (req.method === "POST") {
        if (!canMintKeys) return reply({ error: "no such endpoint" }, 404);
        // The real one needs the password; refusing without it is what
        // makes "the password is spent, once" a real statement.
        if (!req.headers.authorization?.startsWith("Basic ")) {
          return reply({ error: "unauthorized" }, 401);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        seen.minted++;
        const made = {
          id: `key-${seen.minted}`,
          key: `minted-key-${seen.minted}`,
          comment: body.comment ?? "",
          userId: "usr-1",
          createdDate: "2026-01-01T00:00:00Z",
          lastModifiedDate: "2026-01-01T00:00:00Z",
        };
        seen.keys.push(made);
        return reply(made);
      }
      if (req.method === "GET") return reply(seen.keys);
    }

    const keyMatch = url.pathname.match(/^\/api\/v2\/users\/me\/api-keys\/(.+)$/);
    if (keyMatch && req.method === "DELETE") {
      seen.keys = seen.keys.filter((k) => k.id !== decodeURIComponent(keyMatch[1]));
      res.writeHead(204).end();
      return;
    }

    if (url.pathname === "/api/v1/series" ) {
      return reply({ content: [
        { id: "ser-1", name: "Blue Lock", libraryId: "lib-01234567",
          metadata: { title: "Blue Lock" }, booksUnreadCount: 3 },
      ], last: true });
    }
    if (url.pathname === "/api/v1/series/ser-1") {
      return reply({ id: "ser-1", name: "Blue Lock", booksUnreadCount: 3,
        metadata: { title: "Blue Lock", summary: "Football.", status: "ONGOING",
          publisher: "Kodansha", genres: ["Sports"], tags: ["football"] } });
    }
    if (url.pathname === "/api/v1/series/ser-1/books") {
      return reply({ content: [
        { id: "bk-1", number: 1, name: "Chapter 1", created: "2021-01-01T00:00:00Z",
          metadata: { title: "Chapter 1", number: "1" }, media: { pagesCount: 20 },
          readProgress: { page: 5, completed: false } },
        { id: "bk-2", number: 2, name: "Chapter 2", created: "2021-01-08T00:00:00Z",
          metadata: { title: "Chapter 2", number: "2" }, media: { pagesCount: 18 },
          readProgress: { page: 18, completed: true } },
      ], last: true });
    }
    if (url.pathname === "/api/v1/books/bk-1/pages") {
      return reply([{ number: 1 }, { number: 2 }, { number: 3 }]);
    }
    if (url.pathname === "/api/v1/books/bk-1/read-progress" && req.method === "PATCH") {
      seen.progress = JSON.parse(Buffer.concat(chunks).toString());
      return reply({}, 204);
    }
    reply({ error: "not found" }, 404);
  });

  return { server, seen };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

// ------------------------------------------------------------- main

const main = async () => {
  const dir = await mkdtemp(join(tmpdir(), "shelf-drivers-"));
  const suw = fakeSuwayomi();
  const kom = fakeKomga();
  const suwURL = await listen(suw.server);
  const komURL = await listen(kom.server);

  const port = 3400 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [join(HERE, "server.mjs")], {
    env: {
      ...process.env,
      DRIVERS_PORT: String(port),
      DRIVERS_HOST: "127.0.0.1",
      DRIVERS_FILE: join(dir, "drivers.json"),
      ADMIN_USERNAME: ADMIN.user,
      ADMIN_PASSWORD: ADMIN.pass,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => {
    const line = String(d).trim();
    if (line && !line.includes("ExperimentalWarning") && !line.startsWith("(Use ")) {
      console.log(`  [service] ${line}`);
    }
  });

  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + "/healthz")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  try {
    const health = await fetch(base + "/healthz").then((r) => r.json());
    check("healthz lists the drivers it has",
      health.drivers?.includes("suwayomi") && health.drivers?.includes("komga"),
      JSON.stringify(health.drivers));

    const noAuth = await fetch(base + "/sources").then((r) => r.status);
    check("everything needs the credential", noAuth === 401, `got ${noAuth}`);

    // --- probing -----------------------------------------------------
    const addBad = await call(base, "POST", "/sources", { baseUrl: "not-a-url" });
    check("a bad URL is refused", addBad.status === 400, `got ${addBad.status}`);

    const addSuw = await call(base, "POST", "/sources", { name: "Fake Suwayomi", baseUrl: suwURL });
    check("a Suwayomi is recognised", addSuw.body.source?.kind === "suwayomi",
      JSON.stringify(addSuw.body).slice(0, 120));
    const S = addSuw.body.source?.id;

    const addKom = await call(base, "POST", "/sources", { name: "Fake Komga", baseUrl: komURL });
    check("a Komga is recognised", addKom.body.source?.kind === "komga",
      JSON.stringify(addKom.body).slice(0, 120));
    const K = addKom.body.source?.id;

    check(
      "the two claim different capabilities",
      addSuw.body.source.capabilities.includes("extensions")
        && !addKom.body.source.capabilities.includes("extensions")
        && addKom.body.source.capabilities.includes("pages"),
      `${addSuw.body.source.capabilities} vs ${addKom.body.source.capabilities}`
    );

    // --- what gets kept, and what gets spent --------------------------
    //
    // The whole point of `auth: "apikey"`: a password handed to a
    // Komga should be exchanged for a key and then be gone, including
    // from the file on disk. These run against their own fake servers
    // so the recorded credentials belong to one scenario each.

    check("a source given no credentials keeps none",
      addKom.body.source?.auth === "none", `auth was ${addKom.body.source?.auth}`);

    const minting = fakeKomga();
    const mintURL = await listen(minting.server);
    const addMint = await call(base, "POST", "/sources", {
      name: "Komga with a password", baseUrl: mintURL,
      username: "reader", password: "hunter2-not-a-real-one",
    });
    const M = addMint.body.source?.id;

    check("a password is exchanged for a key",
      addMint.body.source?.auth === "apikey" && minting.seen.minted === 1,
      `auth ${addMint.body.source?.auth}, minted ${minting.seen.minted}`);

    check("the key is named for whoever reads it later",
      minting.seen.keys[0]?.comment === "Shelf server",
      JSON.stringify(minting.seen.keys[0]?.comment));

    const onDisk = await readFile(join(dir, "drivers.json"), "utf8");
    check("and the password never reaches the disk",
      !onDisk.includes("hunter2-not-a-real-one") && onDisk.includes("minted-key-1"),
      onDisk.includes("hunter2-not-a-real-one") ? "the password is in drivers.json" : "no key stored");

    minting.seen.sawBasic = null;
    await call(base, "GET", `/sources/${M}/series/ser-1`);
    check("later requests carry the key, not a password",
      minting.seen.sawKey === "minted-key-1" && minting.seen.sawBasic === null,
      `key ${minting.seen.sawKey}, basic ${minting.seen.sawBasic ? "sent" : "none"}`);

    const goneMint = await call(base, "DELETE", `/sources/${M}`);
    check("removing the source hands the key back",
      goneMint.body.revoked === true && minting.seen.keys.length === 0,
      `revoked ${goneMint.body.revoked}, ${minting.seen.keys.length} left`);
    minting.server.close();

    // A Komga too old for /api-keys must not make adding a source
    // fail. It falls back to the password and says that it did, which
    // is the part that matters: the app can tell the person the truth.
    const oldKomga = fakeKomga({ canMintKeys: false });
    const oldURL = await listen(oldKomga.server);
    const addOld = await call(base, "POST", "/sources", {
      name: "Older Komga", baseUrl: oldURL,
      username: "reader", password: "second-not-a-real-one",
    });
    check("a server that cannot mint falls back and says so",
      addOld.status === 201 && addOld.body.source?.auth === "basic",
      `status ${addOld.status}, auth ${addOld.body.source?.auth}`);
    await call(base, "DELETE", `/sources/${addOld.body.source?.id}`);
    oldKomga.server.close();

    const listed = await call(base, "GET", "/sources");
    check("a password is never handed back",
      !JSON.stringify(listed.body).includes("password"));

    // The two addresses of a driven server. Metadata comes through
    // this service, pages are fetched by the phone, so a page URL has
    // to be built from the address the phone was given.
    const twoWay = await call(base, "POST", "/sources", {
      name: "Reachable two ways", baseUrl: suwURL, publicUrl: "https://outside.example:8443",
    });
    check("a source can be reached one way and served another",
      twoWay.body.source?.publicUrl === "https://outside.example:8443",
      JSON.stringify(twoWay.body.source));
    const T = twoWay.body.source?.id;
    const outside = await call(base, "GET", `/sources/${T}/chapters/55/pages`);
    check("pages are addressed as the phone sees the server",
      outside.body.pages?.[0]?.startsWith("https://outside.example:8443"),
      JSON.stringify(outside.body.pages));
    const outsideCover = await call(base, "GET", `/sources/${T}/search?q=jujutsu`);
    check("so are covers",
      outsideCover.body.results?.[0]?.cover?.startsWith("https://outside.example:8443"),
      String(outsideCover.body.results?.[0]?.cover));
    const badPublic = await call(base, "POST", "/sources", {
      baseUrl: suwURL, publicUrl: "suwayomi:4567",
    });
    check("a publicUrl without a scheme is refused", badPublic.status === 400, `got ${badPublic.status}`);
    await call(base, "DELETE", `/sources/${T}`);
    const defaulted = await call(base, "GET", "/sources");
    check("publicUrl defaults to the service's own address",
      defaulted.body.sources?.every((s) => s.publicUrl === s.baseUrl),
      JSON.stringify(defaulted.body.sources?.map((s) => [s.baseUrl, s.publicUrl])));

    // --- the same contract over both ---------------------------------
    const sSearch = await call(base, "GET", `/sources/${S}/search?q=jujutsu`);
    check("Suwayomi search returns the common shape",
      sSearch.body.results?.[0]?.title === "Jujutsu Kaisen"
        && sSearch.body.results[0].cover.startsWith(suwURL),
      JSON.stringify(sSearch.body).slice(0, 140));

    const kSearch = await call(base, "GET", `/sources/${K}/search?q=blue`);
    check("Komga search returns the same shape",
      kSearch.body.results?.[0]?.title === "Blue Lock"
        && kSearch.body.results[0].cover.startsWith(komURL),
      JSON.stringify(kSearch.body).slice(0, 140));

    const noQ = await call(base, "GET", `/sources/${S}/search`);
    check("a search needs a query", noQ.status === 400, `got ${noQ.status}`);

    const sSeries = await call(base, "GET", `/sources/${S}/series/1`);
    check("Suwayomi series carries author, status and genres",
      sSeries.body.series?.author === "Akutami Gege"
        && sSeries.body.series.status === "COMPLETED"
        && sSeries.body.series.genres.length === 2,
      JSON.stringify(sSeries.body).slice(0, 140));

    const kSeries = await call(base, "GET", `/sources/${K}/series/ser-1`);
    check("Komga series fills the same fields",
      kSeries.body.series?.title === "Blue Lock"
        && kSeries.body.series.genres.includes("Sports")
        && kSeries.body.series.unread === 3,
      JSON.stringify(kSeries.body).slice(0, 140));

    const sCh = await call(base, "GET", `/sources/${S}/series/1/chapters`);
    check("Suwayomi chapters keep position apart from id",
      sCh.body.chapters?.[0]?.id === 55 && sCh.body.chapters[0].position === 1
        && sCh.body.chapters[1].id === 56,
      JSON.stringify(sCh.body.chapters?.[0]));
    check("an unread chapter reports pageCount -1, not 0",
      sCh.body.chapters?.[0]?.pageCount === -1,
      String(sCh.body.chapters?.[0]?.pageCount));
    check("upload dates survive being a string or a number",
      typeof sCh.body.chapters?.[0]?.uploadedAt === "string"
        && typeof sCh.body.chapters?.[1]?.uploadedAt === "string");

    const kCh = await call(base, "GET", `/sources/${K}/series/ser-1/chapters`);
    check("Komga chapters land in the same shape",
      kCh.body.chapters?.length === 2 && kCh.body.chapters[0].pageCount === 20,
      JSON.stringify(kCh.body.chapters?.[0]));
    check("Komga's 1-based progress becomes 0-based",
      kCh.body.chapters?.[0]?.lastPageRead === 4,
      String(kCh.body.chapters?.[0]?.lastPageRead));
    check("a book Komga holds is already downloaded",
      kCh.body.chapters?.[0]?.isDownloaded === true);

    const sPages = await call(base, "GET", `/sources/${S}/chapters/55/pages`);
    check("Suwayomi pages come back absolute",
      sPages.body.pages?.length === 2 && sPages.body.pages[0].startsWith(suwURL),
      JSON.stringify(sPages.body.pages));

    const kPages = await call(base, "GET", `/sources/${K}/chapters/bk-1/pages`);
    check("Komga pages come back absolute",
      kPages.body.pages?.length === 3 && kPages.body.pages[0].startsWith(komURL),
      JSON.stringify(kPages.body.pages));

    // --- writes ------------------------------------------------------
    await call(base, "POST", `/sources/${S}/chapters/55/progress`, { page: 7, read: false });
    check("Suwayomi progress is written through",
      suw.seen.progress?.page === 7 && suw.seen.progress?.read === false,
      JSON.stringify(suw.seen.progress));

    await call(base, "POST", `/sources/${K}/chapters/bk-1/progress`, { page: 7, read: false });
    check("Komga progress is written 1-based",
      kom.seen.progress?.page === 8, JSON.stringify(kom.seen.progress));

    await call(base, "POST", `/sources/${K}/chapters/bk-1/progress`, { page: 0, read: true });
    check("finishing a Komga book sets completed",
      kom.seen.progress?.completed === true, JSON.stringify(kom.seen.progress));

    await call(base, "POST", `/sources/${S}/series/1/follow`, { follow: true });
    check("following is written through",
      suw.seen.followed?.v === true, JSON.stringify(suw.seen.followed));

    // --- capability refusals -----------------------------------------
    const kFollow = await call(base, "POST", `/sources/${K}/series/ser-1/follow`, { follow: true });
    check("Komga refuses follow with 501, not a crash",
      kFollow.status === 501, `got ${kFollow.status}`);

    const kExt = await call(base, "GET", `/sources/${K}/extensions`);
    check("Komga refuses extensions with 501", kExt.status === 501, `got ${kExt.status}`);

    const sExt = await call(base, "GET", `/sources/${S}/extensions`);
    check("Suwayomi lists extensions",
      sExt.body.extensions?.[0]?.name === "MangaDex"
        && sExt.body.extensions[0].icon.startsWith(suwURL),
      JSON.stringify(sExt.body).slice(0, 120));

    await call(base, "POST", `/sources/${S}/extensions/x.y.mangadex`, { action: "install" });
    check("installing an extension is passed on",
      suw.seen.installed?.id === "x.y.mangadex", JSON.stringify(suw.seen.installed));

    const badAction = await call(base, "POST", `/sources/${S}/extensions/x.y.mangadex`, { action: "explode" });
    check("an unknown extension action is refused", badAction.status === 400, `got ${badAction.status}`);

    // --- unknown sources ----------------------------------------------
    const ghost = await call(base, "GET", "/sources/nope/search?q=x");
    check("an unknown source is a 404", ghost.status === 404, `got ${ghost.status}`);

    const removed = await call(base, "DELETE", `/sources/${K}`);
    check("a source can be removed", removed.status === 200, `got ${removed.status}`);
    const after = await call(base, "GET", `/sources/${K}/series/ser-1`);
    check("and stops answering", after.status === 404, `got ${after.status}`);

    // --- against a real server, when one is offered --------------------
    if (process.env.SUWAYOMI_URL) {
      console.log("\n  --- against the real server at " + process.env.SUWAYOMI_URL);
      const real = await call(base, "POST", "/sources", {
        name: "Real", baseUrl: process.env.SUWAYOMI_URL,
      });
      check("the real server is recognised as Suwayomi",
        real.body.source?.kind === "suwayomi", JSON.stringify(real.body).slice(0, 140));

      if (real.body.source) {
        const R = real.body.source.id;
        const exts = await call(base, "GET", `/sources/${R}/extensions`);
        check("it lists real extensions",
          (exts.body.extensions?.length ?? 0) > 100,
          `${exts.body.extensions?.length} extensions`);

        const found = await call(base, "GET", `/sources/${R}/search?q=jujutsu%20kaisen`);
        check("searching real extensions finds something",
          (found.body.results?.length ?? 0) > 0,
          `${found.body.results?.length} results`);
      }
    }
  } finally {
    child.kill("SIGTERM");
    suw.server.close();
    kom.server.close();
    await rm(dir, { recursive: true, force: true });
  }

  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
};

await main();
