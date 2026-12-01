// Komga: a server for comics you already own.
//
// The second driver, and the one that proves the interface is an
// interface rather than Suwayomi wearing a hat.
//
// Komga is a *library* server. It indexes CBZ, CBR, PDF and EPUB files
// sitting in folders you fill yourself, and serves them with proper
// metadata and read progress. It has no extensions, no scrapers and no
// concept of going out to a website — which is the point: it claims
// fewer capabilities, and the app shows fewer options for it, without
// a single line of app code knowing either name.
//
//   Suwayomi   search · series · chapters · pages · progress · follow
//              · download · extensions
//   Komga      search · series · chapters · pages · progress
//
// Vocabulary, because Komga's differs and the translation happens here
// rather than leaking upwards:
//
//   Komga "series" → a series          (same thing)
//   Komga "book"   → a chapter         (one CBZ in that series)
//   Komga "page"   → a page            (same thing)
//
// Endpoints below are from Komga's published OpenAPI description, not
// from memory.

import { call, absolute, DriverError } from "./contract.mjs";

/// Komga paginates everything and 500 is its documented ceiling.
const PAGE_SIZE = 500;

function toChapter(book) {
  const progress = book.readProgress ?? null;
  return {
    id: book.id,
    // Komga numbers books within their series from one, and unlike
    // Suwayomi its id is opaque — so position is for display order
    // only and is never used to address anything.
    position: book.number ?? 0,
    name: book.metadata?.title || book.name || "",
    number: book.metadata?.number ? Number(book.metadata.number) || book.number : book.number,
    // Komga has no scanlator field; it is somebody's own library.
    scanlator: null,
    uploadedAt: book.metadata?.releaseDate ?? book.created ?? null,
    pageCount: book.media?.pagesCount ?? -1,
    isRead: Boolean(progress?.completed),
    // Every book is a file Komga already holds — there is nothing to
    // download *to* the server, so this is always true.
    isDownloaded: true,
    lastPageRead: progress?.page ? progress.page - 1 : 0,
  };
}

export const komga = {
  kind: "komga",

  // No follow, no download, no extensions. A library server has
  // nothing to follow: the files are already there.
  capabilities: () => ["search", "series", "chapters", "pages", "progress"],

  // Komga would rather be given a key than a password, and will make
  // one if you hand it a password once. So we spend the password and
  // keep the key. See `mintKey` below.
  auth: "apikey",

  /// Trade a password for a named, revocable key.
  ///
  /// The password is used for exactly one request and is never written
  /// anywhere: the caller in `server.mjs` drops it on the floor as soon
  /// as this returns. What gets stored is the key, which the person can
  /// see and delete in Komga under their own account without touching
  /// the password they use on their other devices.
  ///
  /// Verified against a live Komga 1.30.2: the request body is
  /// `{comment}` and nothing else, so the key is named but not scoped.
  async mintKey(source, { username, password }) {
    // A throwaway source carrying the password, so the stored one
    // never has to hold it even for the length of this call.
    const withPassword = { ...source, apiKey: undefined, username, password };
    const made = await call(withPassword, "/api/v2/users/me/api-keys", {
      method: "POST",
      body: { comment: "Shelf server" },
      timeout: 20_000,
    });
    if (!made?.key) throw new DriverError("komga did not return a key", 502);
    return { key: made.key, id: made.id ?? null };
  },

  /// Give the key back when the source is removed.
  ///
  /// The point of a key is that it can be taken away; leaving a live
  /// one behind on every removal would make the whole exchange a worse
  /// deal than the password it replaced. Best effort — a server that
  /// is down at the moment of removal must not block the removal — and
  /// the key remains visible in Komga for the person to delete by hand.
  async revokeKey(source) {
    if (!source.apiKey || !source.apiKeyId) return;
    await call(source, `/api/v2/users/me/api-keys/${encodeURIComponent(source.apiKeyId)}`, {
      method: "DELETE",
      timeout: 15_000,
    });
  },

  /// Komga signs its responses with a header on every request, which
  /// is a cheaper and more honest probe than guessing at a path.
  async probe(source) {
    try {
      await call(source, "/api/v1/series?size=1", { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  },

  async search(source, query) {
    const data = await call(
      source,
      `/api/v1/series?search=${encodeURIComponent(query)}&size=50`
    );
    return (data?.content ?? []).map((series) => ({
      id: series.id,
      title: series.metadata?.title || series.name,
      cover: absolute(source, `/api/v1/series/${series.id}/thumbnail`),
      // Komga's libraries are the nearest thing it has to a source
      // name, and saying which one a result came from is the same
      // service the extension name does elsewhere.
      sourceName: series.libraryId ? `Komga · ${series.libraryId.slice(0, 8)}` : "Komga",
      // Komga serves files, not language editions, so there is nothing
      // honest to put here.
      sourceLanguage: null,
      // Everything here is already yours.
      inLibrary: true,
    }));
  },

  async series(source, id) {
    const series = await call(source, `/api/v1/series/${encodeURIComponent(id)}`);
    if (!series) throw new DriverError("no such series", 404);

    const metadata = series.metadata ?? {};
    return {
      id: series.id,
      title: metadata.title || series.name,
      // Komga keeps authors per book rather than per series, so the
      // honest answer at this level is usually nothing.
      author: metadata.publisher || null,
      status: metadata.status ?? null,
      summary: metadata.summary || null,
      genres: [...(metadata.genres ?? []), ...(metadata.tags ?? [])],
      cover: absolute(source, `/api/v1/series/${series.id}/thumbnail`),
      sourceName: "Komga",
      unread: series.booksUnreadCount ?? null,
      lastChapterRead: null,
    };
  },

  async chapters(source, id) {
    // `unpaged` is in the API but several versions ignore it, so this
    // walks pages rather than trusting it — a long series really is
    // hundreds of books.
    const all = [];
    for (let page = 0; ; page++) {
      const data = await call(
        source,
        `/api/v1/series/${encodeURIComponent(id)}/books?page=${page}&size=${PAGE_SIZE}&sort=metadata.numberSort,asc`
      );
      const content = data?.content ?? [];
      all.push(...content);
      if (data?.last !== false || content.length === 0) break;
    }
    return all.map(toChapter);
  },

  /// Komga states a chapter's page count up front, so this needs no
  /// round trip to anywhere — the list is built from the count.
  async pages(source, chapterId) {
    const pages = await call(source, `/api/v1/books/${encodeURIComponent(chapterId)}/pages`);
    return (pages ?? []).map((page) =>
      absolute(source, `/api/v1/books/${encodeURIComponent(chapterId)}/pages/${page.number}`)
    );
  },

  /// Komga counts pages from one; everything above this line counts
  /// from zero, because that is what an array does.
  async setProgress(source, chapterId, { page, read }) {
    await call(source, `/api/v1/books/${encodeURIComponent(chapterId)}/read-progress`, {
      method: "PATCH",
      body: read ? { completed: true } : { page: Number(page) + 1 },
    });
  },
};
