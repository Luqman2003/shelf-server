// Suwayomi: a manga server that runs Tachiyomi's extensions.
//
// The richest driver, because Suwayomi can do the thing no catalog
// format expresses — go out to a site nobody has asked about yet and
// come back with results. Everything here is GraphQL against
// `/api/graphql`.
//
// Ported from the Swift that used to live in the iOS app. The traps
// below were all found by running it against a real server, and are
// worth keeping in the comments because none of them is guessable.

import { call, absolute, DriverError } from "./contract.mjs";

const ENDPOINT = "/api/graphql";

/// One GraphQL round trip.
///
/// GraphQL reports failure in the body with a 200, so the status code
/// alone never says whether this worked.
async function gql(source, query, variables = {}) {
  const payload = await call(source, ENDPOINT, {
    method: "POST",
    body: { query, variables },
  });

  if (payload?.errors?.length) {
    throw new DriverError(payload.errors[0].message ?? "the server refused that");
  }
  if (!payload?.data) throw new DriverError("the server returned no data");
  return payload.data;
}

/// Milliseconds, as a number or a string depending on the field.
function asDate(raw) {
  const millis = typeof raw === "string" ? Number(raw) : raw;
  return Number.isFinite(millis) && millis > 0 ? new Date(millis).toISOString() : null;
}

function toChapter(node) {
  return {
    id: node.id,
    // Where it sits in the series. Suwayomi's own OPDS feed addresses
    // chapters by THIS and not by `id`, which is the single nastiest
    // trap in this integration: for the first series you ever add the
    // two coincide, so confusing them works perfectly on the thing you
    // tested with and downloads the wrong chapter of everything else.
    position: node.sourceOrder,
    name: node.name ?? "",
    number: node.chapterNumber ?? node.sourceOrder,
    scanlator: node.scanlator || null,
    uploadedAt: asDate(node.uploadDate),
    // -1, not 0, until somebody opens it: the server has never been to
    // the source to count them.
    pageCount: node.pageCount ?? -1,
    isRead: Boolean(node.isRead),
    isDownloaded: Boolean(node.isDownloaded),
    lastPageRead: node.lastPageRead ?? 0,
  };
}

export const suwayomi = {
  kind: "suwayomi",

  capabilities: () => [
    "search", "series", "chapters", "pages",
    "progress", "follow", "download", "extensions",
  ],

  // Suwayomi has no API keys. Its `server.authMode` is NONE, BASIC_AUTH,
  // SIMPLE_LOGIN or UI_LOGIN, and the first is the default — so most
  // installs hand this service no credentials at all and nothing about
  // them is written down. Declared "basic" for the ones that do.
  auth: "basic",

  /// Asks whether the schema defines a type only this family has.
  ///
  /// Not vendor-neutral, and worth being honest about: there is no
  /// agreed way to ask "can you search your own sources". What this
  /// does buy is that it works across forks and compatible builds, it
  /// never pins a version, and a server that drops the capability
  /// stops being offered it rather than erroring.
  async probe(source) {
    try {
      const data = await gql(source, `{ __type(name: "FetchSourceMangaInput") { name } }`);
      return data.__type?.name === "FetchSourceMangaInput";
    } catch {
      return false;
    }
  },

  /// Searches every installed extension at once.
  ///
  /// Each one is a request out to a different site, so they are slow
  /// and uneven and some will not answer. They run together and a
  /// failure costs the search nothing but its own results.
  async search(source, query) {
    const { sources } = await gql(source, `{ sources { nodes { id displayName lang } } }`);
    const list = sources?.nodes ?? [];
    if (!list.length) return [];

    const mutation = `
      mutation Search($s: LongString!, $q: String!) {
        fetchSourceManga(input: { source: $s, type: SEARCH, query: $q, page: 1 }) {
          mangas { id title inLibrary thumbnailUrl }
        }
      }`;

    const batches = await Promise.allSettled(
      list.map(async (extension) => {
        const data = await gql(source, mutation, { s: extension.id, q: query });
        return (data.fetchSourceManga?.mangas ?? []).map((manga) => ({
          id: manga.id,
          title: manga.title,
          cover: manga.thumbnailUrl ? absolute(source, manga.thumbnailUrl) : null,
          sourceName: extension.displayName,
          // The language the extension serves. A search for a popular
          // title comes back once per language edition, and a reader on
          // a Japanese phone should not be handed the Portuguese one
          // because it answered first — so the client needs this to
          // rank them.
          sourceLanguage: extension.lang ?? null,
          inLibrary: Boolean(manga.inLibrary),
        }));
      })
    );

    return batches.flatMap((b) => (b.status === "fulfilled" ? b.value : []));
  },

  async series(source, id) {
    const data = await gql(
      source,
      `query S($id: Int!) {
        manga(id: $id) {
          id title author status description genre thumbnailUrl unreadCount
          source { displayName }
          lastReadChapter { name }
        }
      }`,
      { id: Number(id) }
    );

    const manga = data.manga;
    if (!manga) throw new DriverError("no such series", 404);

    return {
      id: manga.id,
      title: manga.title ?? "Untitled",
      author: manga.author || null,
      status: manga.status ?? null,
      summary: manga.description || null,
      genres: manga.genre ?? [],
      cover: manga.thumbnailUrl ? absolute(source, manga.thumbnailUrl) : null,
      sourceName: manga.source?.displayName ?? null,
      unread: manga.unreadCount ?? null,
      lastChapterRead: manga.lastReadChapter?.name ?? null,
    };
  },

  /// Every chapter, in one request.
  ///
  /// All of them deliberately. Suwayomi's OPDS feed pages at a
  /// hundred, newest first, which is how a 276-chapter series once
  /// reached a shelf with 200 of them starting at chapter 77.
  async chapters(source, id) {
    const data = await gql(
      source,
      `query C($id: Int!) {
        manga(id: $id) {
          chapters { nodes {
            id sourceOrder name chapterNumber scanlator uploadDate
            pageCount isRead isDownloaded lastPageRead
          } }
        }
      }`,
      { id: Number(id) }
    );
    return (data.manga?.chapters?.nodes ?? []).map(toChapter);
  },

  /// Where a chapter's pages are.
  ///
  /// This is also what makes `pageCount` real: asking how many pages
  /// there are and asking where they are is the same question, because
  /// the server has to go to the source either way.
  async pages(source, chapterId) {
    const data = await gql(
      source,
      `mutation P($id: Int!) {
        fetchChapterPages(input: { chapterId: $id }) {
          pages
          chapter { id pageCount }
        }
      }`,
      { id: Number(chapterId) }
    );
    return (data.fetchChapterPages?.pages ?? []).map((p) => absolute(source, p));
  },

  async setProgress(source, chapterId, { page, read }) {
    await gql(
      source,
      `mutation Progress($id: Int!, $page: Int!, $read: Boolean!) {
        updateChapter(input: { id: $id, patch: { lastPageRead: $page, isRead: $read } }) {
          chapter { id }
        }
      }`,
      { id: Number(chapterId), page: Number(page), read: Boolean(read) }
    );
  },

  /// Follows or stops following a series.
  ///
  /// Following is not "download everything": a long series is
  /// gigabytes of somebody's disk and nobody asked for that by tapping
  /// a button. It buys the one thing that cannot be had otherwise —
  /// new chapters arriving on their own.
  async setFollowed(source, id, followed) {
    await gql(
      source,
      `mutation F($id: Int!, $v: Boolean!) {
        updateManga(input: { id: $id, patch: { inLibrary: $v } }) { manga { id inLibrary } }
      }`,
      { id: Number(id), v: Boolean(followed) }
    );
  },

  async download(source, chapterIds) {
    if (!chapterIds.length) return;
    await gql(
      source,
      `mutation D($ids: [Int!]!) {
        enqueueChapterDownloads(input: { ids: $ids }) { clientMutationId }
      }`,
      { ids: chapterIds.map(Number) }
    );
  },

  /// Everything the server's repositories offer, installed or not.
  ///
  /// About 1,700 on a stock set, which is 400KB — one request, because
  /// paging it would mean a round trip per keystroke against a list
  /// that does not change while you are looking at it.
  async extensions(source) {
    const data = await gql(
      source,
      `{ extensions { nodes {
          pkgName name lang versionName isInstalled hasUpdate isObsolete iconUrl
      } } }`
    );
    return (data.extensions?.nodes ?? []).map((node) => ({
      pkgName: node.pkgName,
      name: node.name,
      language: node.lang ?? "",
      version: node.versionName ?? "",
      isInstalled: Boolean(node.isInstalled),
      hasUpdate: Boolean(node.hasUpdate),
      isObsolete: Boolean(node.isObsolete),
      icon: node.iconUrl ? absolute(source, node.iconUrl) : null,
    }));
  },

  /// Install, remove or update one extension.
  ///
  /// This asks another machine to install software. Worth noticing
  /// every time it is read, which is why it is spelled out rather than
  /// hidden behind a boolean.
  async setExtension(source, pkgName, action) {
    const patch = { install: "install: true", uninstall: "uninstall: true", update: "update: true" }[action];
    if (!patch) throw new DriverError(`unknown extension action: ${action}`, 400);

    await gql(
      source,
      `mutation E($id: String!) {
        updateExtension(input: { id: $id, patch: { ${patch} } }) {
          extension { pkgName isInstalled hasUpdate }
        }
      }`,
      { id: pkgName }
    );
  },

  /// Re-read the repositories, so newly published extensions appear.
  async refreshExtensions(source) {
    await gql(source, `mutation { fetchExtensions(input: {}) { clientMutationId } }`);
  },

  /// Fetch a series' details and chapter list from the source.
  ///
  /// A series found by searching is a stub — title and cover and
  /// nothing else — until somebody asks. Without this a freshly added
  /// series looks like it has no chapters, when really nobody had ever
  /// looked.
  async refresh(source, id) {
    await gql(
      source,
      `mutation R($id: Int!) {
        fetchMangaAndChapters(input: { id: $id, fetchManga: true, fetchChapters: true }) {
          manga { id }
        }
      }`,
      { id: Number(id) }
    );
  },
};
