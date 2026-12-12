// The demo's books: downloaded once from Project Gutenberg and Wikimedia
// Commons, and stamped so a reading group can tell which edition it has.
//
// Everything here is in the public domain in the United States, and the
// review notes say so with links. Keep it that way: App Review can ask
// for proof of rights to whatever a demo serves.

import { mkdir, writeFile, rename, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";

const BOOKS = process.env.BOOKS_DIR || "/books";
const NS = "https://github.com/Luqman2003/shelf-server/ns#";
const AGENT = "Mozilla/5.0 (compatible; demo-server-setup)";

export const NOVELS = [
  { id: 11, title: "Alice's Adventures in Wonderland", author: "Lewis Carroll" },
  { id: 35, title: "The Time Machine", author: "H. G. Wells" },
  { id: 55, title: "The Wonderful Wizard of Oz", author: "L. Frank Baum" },
  { id: 84, title: "Frankenstein", author: "Mary Shelley" },
  { id: 1661, title: "The Adventures of Sherlock Holmes", author: "Arthur Conan Doyle" },
];
export const novelRef = (id) => `gutenberg:${id}`;
export const novelPath = (book) => join(BOOKS, `${book.title}.epub`);

export const COMIC = {
  title: "Little Nemo in Slumberland",
  author: "Winsor McCay",
  ref: "commons:little-nemo-1905",
  // 12 November is left out on purpose: its story is about slaves, which
  // is not what a demo should open on.
  chapters: [
    ["Little Nemo 1905-10-15.jpg", "Little Nemo in Slumberland (1905-10-22).jpeg", "Little Nemo 1905-10-29.jpg"],
    ["Little Nemo 1905-11-05.jpg", "Little Nemo 1905-11-19.jpg"],
  ],
};

const exists = (path) => access(path).then(() => true, () => false);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/// One try. These are free services other people pay for, so a refusal
/// is answered by waiting at least a minute (`keeper.mjs`), and what
/// already arrived is never asked for again.
async function download(url) {
  const res = await fetch(url, { headers: { "user-agent": AGENT } });
  if (!res.ok) {
    const error = new Error(`${res.status} from ${url}`);
    error.waitSeconds = Math.max(60, Number(res.headers.get("retry-after")) || 0);
    throw error;
  }
  return Buffer.from(await res.arrayBuffer());
}

/// Beside and renamed, so the catalog never indexes half a file.
async function put(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, bytes);
  await rename(`${path}.part`, path);
}

function packagePath(files) {
  return strFromU8(files["META-INF/container.xml"]).match(/full-path="([^"]+)"/)[1];
}

function stampNovel(bytes, ref) {
  const files = unzipSync(new Uint8Array(bytes));
  const path = packagePath(files);
  let opf = strFromU8(files[path]);
  opf = opf.replace("</metadata>", `<meta property="shelf:source-ref">${ref}</meta></metadata>`);
  opf = opf.replace(/<package\b[^>]*>/, (tag) =>
    /\bprefix="/.test(tag)
      ? tag.replace(/\bprefix="([^"]*)"/, `prefix="$1 shelf: ${NS}"`)
      : tag.replace(/>$/, ` prefix="shelf: ${NS}">`));
  files[path] = strToU8(opf);
  // EPUB requires `mimetype` first and uncompressed.
  const { mimetype, ...rest } = files;
  return zipSync({ mimetype: [mimetype, { level: 0 }], ...rest });
}

/// Commons keeps a file under the first letters of its name's MD5.
function commonsURL(name) {
  const file = name.replaceAll(" ", "_");
  const md5 = createHash("md5").update(file).digest("hex");
  return `https://upload.wikimedia.org/wikipedia/commons/${md5[0]}/${md5.slice(0, 2)}/${encodeURIComponent(file)}`;
}

export async function prepare(log) {
  for (const book of NOVELS) {
    if (await exists(novelPath(book))) continue;
    log(`getting ${book.title}`);
    const bytes = await download(`https://www.gutenberg.org/ebooks/${book.id}.epub3.images`);
    await put(novelPath(book), stampNovel(bytes, novelRef(book.id)));
    await wait(2000);
  }

  for (const [i, pages] of COMIC.chapters.entries()) {
    const number = i + 1;
    const path = join(BOOKS, "manga", "Wikimedia Commons", COMIC.title, `${COMIC.title} #${String(number).padStart(4, "0")}.cbz`);
    if (await exists(path)) continue;
    log(`getting ${COMIC.title} ${number}`);
    const files = {};
    for (const [n, name] of pages.entries()) {
      // Already compressed, so not compressed again.
      files[`${String(n + 1).padStart(3, "0")}.jpg`] = [new Uint8Array(await download(commonsURL(name))), { level: 0 }];
      await wait(3000);
    }
    // Uncompressed too: the app reads the stamp with two small requests.
    files["ComicInfo.xml"] = [strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>\n<ComicInfo xmlns:shelf="${NS}">` +
      `<Title>Chapter ${number}</Title><Series>${COMIC.title}</Series><Number>${number}</Number>` +
      `<Writer>${COMIC.author}</Writer><Summary>Sunday pages from 1905, as first printed in the New York Herald.</Summary>` +
      `<shelf:SourceRef>${COMIC.ref}</shelf:SourceRef></ComicInfo>\n`), { level: 0 }];
    await put(path, zipSync(files));
  }
}

/// Where a sentence is in a book, in the shape the app's own comments
/// have. Throws when the words are not there: a comment nobody can find
/// in the text would look like the app's fault.
export function anchorFor(epub, exact) {
  const files = unzipSync(new Uint8Array(epub));
  const path = packagePath(files);
  const opf = strFromU8(files[path]);
  const items = new Map([...opf.matchAll(/<item\b[^>]*>/g)].map(([tag]) =>
    [tag.match(/\bid="([^"]+)"/)[1], tag.match(/\bhref="([^"]+)"/)[1]]));
  const base = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
  const text = [...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/g)]
    .map(([, id]) => strFromU8(files[base + decodeURIComponent(items.get(id))] ?? new Uint8Array()))
    .map((html) => html.replace(/<head[\s\S]*?<\/head>/, "").replace(/<[^>]+>/g, "").replace(/\s+/g, " "))
    .join(" ");
  const at = text.indexOf(exact);
  if (at < 0) throw new Error(`not in the book: ${exact}`);
  return {
    exact,
    before: text.slice(Math.max(0, at - 32), at),
    after: text.slice(at + exact.length, at + exact.length + 32),
    progression: at / text.length,
  };
}
