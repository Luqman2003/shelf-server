// What a driver is, and what every one of them has to answer.
//
// A driver teaches this server to talk properly to *another* server —
// one the user already runs, like Suwayomi or Komga. It exists because
// OPDS, which every catalog speaks, has no words for the things people
// actually want: searching inside a source's own extensions, following
// a series for updates, remembering the page you reached, installing
// an extension. Those are verbs, and OPDS describes nouns.
//
// This file is the whole interface. Everything else in `drivers/` is
// either one implementation of it, or the HTTP skin over the top.
//
// ## Why here rather than in the app
//
// Three reasons, in the order they matter:
//
//   1. A driver on this server can be fixed the same afternoon the
//      upstream changes its schema. A driver inside the iPhone app
//      needs a build, a release, and everyone to update.
//   2. One implementation serves every client. The moment there is a
//      second one — Android, a web reader — the app-side version would
//      have to be written again in another language.
//   3. The app stays a reader. It knows OPDS and it knows this
//      contract, and nothing about anybody's GraphQL.
//
// This is the shape Jellyfin uses: providers live in the server and
// its clients are thin. Tachiyomi puts extensions in the app only
// because it has no server to put them in — and Suwayomi exists
// precisely because somebody moved them onto one.
//
// ## What it costs, said plainly
//
// A source is `{ baseUrl, publicUrl?, username?, password?, apiKey? }`:
// `baseUrl` is how THIS service reaches the server and `publicUrl` is
// how the PHONE does, defaulting to the same. See `absolute` below for
// why that distinction is not optional.
//
// Credentials for the driven servers live here now, not only in the
// phone's Keychain. The phone's is hardware-backed and this is a file,
// so that is a real downgrade wherever a password is what gets kept —
// hence 0600, never logged, and `auth: "apikey"` below, which exists
// so the better servers never hand us a password to keep at all.
//
// And this server has to be able to *reach* the servers it drives — so
// a catalog on somebody else's network stays with the app's generic
// OPDS path, which is unchanged and still works.
//
// ## The contract
//
// A driver is a plain object. `probe` decides whether it recognises a
// server at all; everything else is optional, and what a driver omits
// simply is not offered. Komga has no extensions and no concept of
// following, so it implements neither, and the app shows neither —
// capabilities are discovered, not assumed.
//
//   kind               string, e.g. "suwayomi"
//   probe(source)      -> bool    does this driver recognise it?
//   capabilities()     -> string[]  any of: search, series, chapters,
//                                   pages, progress, follow, download,
//                                   extensions
//   auth               "basic" | "apikey" | "none"  (default "basic")
//   mintKey(source, {username, password})  -> {key, id}
//   revokeKey(source)
//
// ## Credentials, and why `auth` exists
//
// "Every server wants a username and a password" is the same kind of
// assumption `capabilities` exists to kill, and it is already false
// for both drivers here. Suwayomi can run with `authMode = NONE`, in
// which case there is nothing to send and nothing to keep. Komga would
// rather be given an API key, and will mint one for you if you hand it
// a password once.
//
// So a driver says how its family wants to be authenticated, and the
// HTTP layer does the right thing on the way in:
//
//   "none"    nothing is stored, because nothing is needed
//   "basic"   username and password, kept — the old behaviour
//   "apikey"  the password is spent, not stored: `mintKey` exchanges
//             it for a named key, the key is kept, the password is
//             dropped before anything is written to disk
//
// The third is the one worth having. A key is revocable on its own
// (`revokeKey` runs when a source is removed) and it is named on the
// server that issued it, so the person can see what this service has
// and take it away without changing a password they use elsewhere.
//
// What it is NOT is scoped. Checked against a live Komga 1.30.2:
// creating a key takes `{comment}` and nothing else — no permission,
// role, library or read-only field anywhere on the request or the key.
// So a leaked key does everything the account does. This narrows the
// blast radius in time and in name, not in authority, and saying
// otherwise would be flattering it.
//
//   search(source, q)                  -> [SeriesSummary]
//   series(source, id)                 -> Series
//   chapters(source, id)               -> [Chapter]
//   pages(source, chapterId)           -> [string]   absolute page URLs
//   setProgress(source, chapterId, {page, read})
//   setFollowed(source, id, followed)
//   download(source, chapterIds[])
//   extensions(source)                 -> [Extension]
//   setExtension(source, pkgName, action)
//
// ## The shapes crossing the wire
//
// Deliberately flat and server-agnostic. A Komga "book" and a Suwayomi
// "chapter" are the same thing to a reader, so they are the same thing
// here, and the driver does the translating rather than the app.
//
//   SeriesSummary { id, title, cover, sourceName, sourceLanguage,
//                   inLibrary }
//   Series        { id, title, author, status, summary, genres, cover,
//                   sourceName, unread, lastChapterRead }
//   Chapter       { id, position, name, number, scanlator, uploadedAt,
//                   pageCount, isRead, isDownloaded, lastPageRead }
//   Extension     { pkgName, name, language, version, isInstalled,
//                   hasUpdate, isObsolete, icon }

/// Every capability a driver may claim. The HTTP layer refuses a route
/// whose capability the driver did not claim, so a missing method can
/// never become a 500.
export const CAPABILITIES = [
  "search",
  "series",
  "chapters",
  "pages",
  "progress",
  "follow",
  "download",
  "extensions",
];

/// What an API key is sent in, unless a source names something else.
///
/// Komga's, and common enough to be the default. A driver whose family
/// disagrees stores `apiKeyHeader` on the source when it mints.
export const API_KEY_HEADER = "X-API-Key";

/// A driver's own fetch, with the source's credentials attached.
///
/// Shared so that no driver has to remember the Basic-auth dance, and
/// so there is exactly one place that knows a secret is being sent.
export async function call(source, path, { method = "GET", body, headers = {}, timeout = 60_000 } = {}) {
  const url = new URL(path, source.baseUrl).toString();

  const sent = { accept: "application/json", ...headers };
  // A key wins over a password, because a source that has both is one
  // mid-upgrade and the key is the one we mean to be using.
  if (source.apiKey) {
    sent[(source.apiKeyHeader || API_KEY_HEADER).toLowerCase()] = source.apiKey;
  } else if (source.username) {
    const raw = `${source.username}:${source.password ?? ""}`;
    sent.authorization = `Basic ${Buffer.from(raw).toString("base64")}`;
  }
  if (body !== undefined && !sent["content-type"]) {
    sent["content-type"] = "application/json";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      method,
      headers: sent,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      // The upstream's own message is usually the useful one, but it
      // can be an HTML error page, so it is truncated rather than
      // forwarded whole.
      const text = (await response.text().catch(() => "")).slice(0, 200);
      throw new DriverError(
        `${source.kind ?? "source"} answered ${response.status}${text ? `: ${text}` : ""}`,
        response.status
      );
    }

    if (response.status === 204) return null;
    const type = response.headers.get("content-type") ?? "";
    return type.includes("json") ? await response.json() : await response.text();
  } finally {
    clearTimeout(timer);
  }
}

/// An absolute URL on the driven server, for things the phone fetches
/// itself — page images, covers.
///
/// Built on `publicUrl`, not `baseUrl`, and the difference is the
/// whole point of this function existing.
///
/// A driven server has two addresses. This service reaches it one way
/// — often a container name on a private network, `http://suwayomi:4567`
/// — and the phone reaches it another, over whatever VPN or hostname
/// the person set up. They are usually the same and occasionally not,
/// and the one that cannot be guessed is the phone's.
///
/// Getting this wrong is invisible until somebody opens a chapter:
/// metadata all arrives correctly, because this service fetched it,
/// and then every page fails, because the phone was handed an address
/// only this container can resolve.
///
/// Absolute, and never proxied through here: a chapter is tens of
/// megabytes and putting it through this service would waste
/// somebody's upstream twice over.
export function absolute(source, path) {
  return new URL(path, source.publicUrl || source.baseUrl).toString();
}

export class DriverError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "DriverError";
    this.status = status;
  }
}
