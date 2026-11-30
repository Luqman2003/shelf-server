#!/usr/bin/env node
// Shelf — split oversized EPUB resources into one resource per chapter.
//
// Some LNReader sources publish a whole volume as a single "chapter".
// The EPUB that comes back is then correct but unreadable to navigate:
// one spine file per volume, one table-of-contents entry per volume,
// and the real chapters sitting inside as <h2> headings with no ids, so
// nothing can link to them. Classroom of the Elite arrives as 68 files
// of ~450 KB, each holding seventeen chapters.
//
// This pass runs after the CLI has written the EPUB and cuts those
// files at their heading boundaries into one resource per chapter,
// rewriting the manifest, the spine, the navigation document and the
// NCX to match. Nothing is thrown away: text before the first heading
// stays with the first section.
//
// Splitting into separate *resources* rather than adding `#fragment`
// anchors is deliberate. Positions in a Readium publication are grouped
// by spine resource, which is what lets the app label a scrub position
// with the chapter it lands in. Fragments inside one file would all
// share that file's position range and every chapter in a volume would
// report the same name.

import { readFile, writeFile, rename, readdir, stat } from "node:fs/promises";
import { join, dirname, basename, extname, posix } from "node:path";
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";

// The heading count is what actually separates the two cases. A source
// that publishes per chapter gives one heading per file — Alya's are
// 11 KB with a single <h2> — so requiring three excludes those outright
// however large they are. The size floor is only a guard against
// cutting up one long chapter that uses headings for scene breaks.
//
// It started at 60 KB and that was too high: it split Classroom of the
// Elite's novel volumes but not its 55 KB and 33 KB short-story
// volumes, so one book came out half divided. 24 KB covers those while
// staying far above any per-chapter file.
export const DEFAULTS = {
  minBytes: Number(process.env.CHAPTERIZE_MIN_BYTES || 24 * 1024),
  minSections: Number(process.env.CHAPTERIZE_MIN_SECTIONS || 3),
};

// Headings that are navigation rather than content. The section is kept
// — removing text from someone's book is not this script's business —
// but it gets no entry of its own, because the navigation document it
// duplicates is the very thing being rebuilt.
const NAVIGATIONAL = /^(table of\s+)?contents(\s+page)?$/i;

const XHTML = /\.x?html?$/i;

// ---------------------------------------------------------------- xml

// These files come from one generator, so they are regular: single
// quotes never appear around attributes and tags are not split across
// lines. That is why reaching for a parser would cost more than it
// returns here. Every edit below is anchored to an exact href that was
// read out of the package, never to a guess at the shape of the markup.

const attr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;

const escapeXML = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/// The text of a heading, with markup and whitespace flattened.
function headingText(html, from) {
  const open = html.slice(from).match(/^<(h[1-6])\b[^>]*>/i);
  if (!open) return "";
  const close = html.toLowerCase().indexOf(`</${open[1].toLowerCase()}>`, from);
  if (close < 0) return "";
  return html
    .slice(from + open[0].length, close)
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#8217;|&rsquo;/g, "’")
    .replace(/\s+/g, " ")
    .trim();
}

/// The heading level that divides this document into the most parts.
///
/// Picking the most parts rather than always h2 is what makes this work
/// across sources: one generator's chapter heading is another's h1.
function headingLevel(html, minSections) {
  let best = null;
  for (const tag of ["h1", "h2", "h3"]) {
    const positions = [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "gi"))].map((m) => m.index);
    if (positions.length >= minSections && (!best || positions.length > best.positions.length)) {
      best = { tag, positions };
    }
  }
  return best;
}

/// "Vol. 05: Light Novel Volume 4.5" -> "V4.5"
///
/// The series volume, not the file's index: those disagree the moment a
/// side-story volume appears, and the series number is the one a reader
/// recognises. Alya's own entries read "V4.5 Chapter 5", and matching
/// that is the whole point of the exercise.
function volumePrefix(title) {
  const named = title.match(/volume\s+([\d.]+)/i);
  if (named) return `V${named[1]}`;
  const numbered = title.match(/\bvol\.?\s*0*([\d.]+)/i);
  if (numbered) return `V${numbered[1]}`;
  return null;
}

// ------------------------------------------------------------- split

/// Cuts one XHTML document into sections at `level` headings.
///
/// Every section carries the original <head>, so the stylesheet links
/// and the charset survive; only the body is divided.
function sectionsOf(html, level) {
  const bodyOpen = html.match(/<body\b[^>]*>/i);
  if (!bodyOpen) return null;
  const start = bodyOpen.index + bodyOpen[0].length;
  const end = html.toLowerCase().lastIndexOf("</body>");
  if (end < start) return null;

  const head = html.slice(0, start);
  const tail = html.slice(end);
  const body = html.slice(start, end);

  const cuts = [...body.matchAll(new RegExp(`<${level}\\b[^>]*>`, "gi"))].map((m) => m.index);
  if (cuts.length < 2) return null;

  // The first section starts at the top of the body, not at the first
  // heading, so anything before it — a cover image, an epigraph — stays
  // in the book instead of being silently dropped on the floor.
  const bounds = [0, ...cuts.slice(1), body.length];

  return cuts.map((cut, i) => ({
    title: headingText(body, cut),
    html: head + body.slice(bounds[i], bounds[i + 1]) + tail,
  }));
}

// ----------------------------------------------------------- package

/// Splits every oversized resource in one EPUB.
///
/// Returns null when there was nothing to do, so a caller can tell a
/// book it left alone from one it rewrote.
export function chapterize(buffer, options = {}) {
  const { minBytes, minSections } = { ...DEFAULTS, ...options };
  const files = unzipSync(new Uint8Array(buffer));

  const containerPath = "META-INF/container.xml";
  if (!files[containerPath]) return null;
  const opfPath = attr(strFromU8(files[containerPath]).match(/<rootfile\b[^>]*>/)?.[0] ?? "", "full-path");
  if (!opfPath || !files[opfPath]) return null;

  let opf = strFromU8(files[opfPath]);
  if (opf.includes("shelf:chapterized")) return null;

  const opfDir = posix.dirname(opfPath);
  const resolve = (href) => posix.normalize(posix.join(opfDir, decodeURIComponent(href)));

  const manifest = [...opf.matchAll(/<item\b[^>]*\/?>/g)].map((m) => ({
    tag: m[0],
    id: attr(m[0], "id"),
    href: attr(m[0], "href"),
    type: attr(m[0], "media-type"),
  }));

  const navItem = manifest.find((i) => (attr(i.tag, "properties") || "").includes("nav"));
  const ncxItem = manifest.find((i) => i.type === "application/x-dtbncx+xml");
  const navPath = navItem ? resolve(navItem.href) : null;
  const ncxPath = ncxItem ? resolve(ncxItem.href) : null;

  let nav = navPath && files[navPath] ? strFromU8(files[navPath]) : null;
  let ncx = ncxPath && files[ncxPath] ? strFromU8(files[ncxPath]) : null;

  const spine = [...opf.matchAll(/<itemref\b[^>]*\/?>/g)].map((m) => ({
    tag: m[0],
    idref: attr(m[0], "idref"),
  }));

  let splitCount = 0;
  let chapterCount = 0;

  for (const ref of spine) {
    const item = manifest.find((i) => i.id === ref.idref);
    if (!item || !item.href || !XHTML.test(item.href)) continue;

    const path = resolve(item.href);
    const raw = files[path];
    if (!raw || raw.length < minBytes) continue;

    const html = strFromU8(raw);
    const level = headingLevel(html, minSections);
    if (!level) continue;

    const sections = sectionsOf(html, level.tag);
    if (!sections || sections.length < minSections) continue;

    // What the navigation document currently calls this resource, which
    // is where the volume number comes from.
    const navHref = navPath ? posix.relative(posix.dirname(navPath), path) : item.href;
    const navEntry = nav?.match(
      new RegExp(`<li\\b[^>]*>\\s*<a\\b[^>]*href="${escapeRe(navHref)}"[^>]*>([\\s\\S]*?)</a>\\s*</li>`, "i")
    );
    const originalTitle = navEntry ? navEntry[1].replace(/<[^>]*>/g, "").trim() : "";
    const prefix = volumePrefix(originalTitle);

    const dir = posix.dirname(path);
    const base = basename(item.href, extname(item.href));
    const made = sections.map((section, i) => {
      const suffix = String(i + 1).padStart(3, "0");
      const href = posix.join(posix.dirname(item.href), `${base}-s${suffix}.xhtml`);
      files[posix.join(dir, `${base}-s${suffix}.xhtml`)] = strToU8(section.html);
      return {
        id: `${item.id}-s${suffix}`,
        href,
        title: prefix ? `${prefix} ${section.title}` : [originalTitle, section.title].filter(Boolean).join(" — "),
        listed: section.title && !NAVIGATIONAL.test(section.title),
      };
    });

    delete files[path];

    const items = made
      .map((m) => `<item id="${m.id}" href="${escapeXML(m.href)}" media-type="application/xhtml+xml"/>`)
      .join("");
    opf = opf.replace(item.tag, items);

    const refs = made.map((m) => `<itemref idref="${m.id}"/>`).join("");
    opf = opf.replace(ref.tag, refs);

    if (nav && navEntry) {
      const lis = made
        .filter((m) => m.listed)
        .map(
          (m) =>
            `<li><a href="${escapeXML(posix.relative(posix.dirname(navPath), posix.join(dir, basename(m.href))))}">${escapeXML(m.title)}</a></li>`
        )
        .join("");
      nav = nav.replace(navEntry[0], lis);
    }

    if (ncx) {
      const ncxHref = posix.relative(posix.dirname(ncxPath), path);
      const point = ncx.match(
        new RegExp(`<navPoint\\b[^>]*>(?:(?!</navPoint>)[\\s\\S])*?src="${escapeRe(ncxHref)}"[\\s\\S]*?</navPoint>`, "i")
      );
      if (point) {
        const points = made
          .filter((m) => m.listed)
          .map(
            (m) =>
              `<navPoint id="np-${m.id}"><navLabel><text>${escapeXML(m.title)}</text></navLabel>` +
              `<content src="${escapeXML(posix.relative(posix.dirname(ncxPath), posix.join(dir, basename(m.href))))}"/></navPoint>`
          )
          .join("");
        ncx = ncx.replace(point[0], points);
      }
    }

    splitCount += 1;
    chapterCount += made.length;
  }

  if (!splitCount) return null;

  // So a second pass leaves it alone even if the sections are still
  // large enough to look like candidates.
  opf = opf.replace(/<\/metadata>/, `<meta property="shelf:chapterized">${splitCount}</meta></metadata>`);

  files[opfPath] = strToU8(opf);
  if (nav && navPath) files[navPath] = strToU8(nav);
  if (ncx && ncxPath) files[ncxPath] = strToU8(ncx);

  // `mimetype` first and stored, per OCF. fflate preserves insertion
  // order, so rebuilding the object in the right order is enough.
  const ordered = {};
  if (files["mimetype"]) ordered["mimetype"] = [files["mimetype"], { level: 0 }];
  for (const [name, data] of Object.entries(files)) {
    if (name !== "mimetype") ordered[name] = data;
  }

  return { buffer: Buffer.from(zipSync(ordered)), resources: splitCount, chapters: chapterCount };
}

/// Rewrites one EPUB in place, via a temporary file so a crash cannot
/// leave a half-written book where a readable one used to be.
export async function chapterizeFile(path, options = {}) {
  const result = chapterize(await readFile(path), options);
  if (!result) return null;
  const temp = `${path}.chapterizing`;
  await writeFile(temp, result.buffer);
  await rename(temp, path);
  return result;
}

/// Every EPUB under a directory, one level of nesting deep — which is
/// how the CLI lays books out.
export async function chapterizeDir(dir, options = {}) {
  const done = [];
  const walk = async (at, depth) => {
    let entries;
    try {
      entries = await readdir(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory() && depth > 0) await walk(path, depth - 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".epub")) {
        try {
          const result = await chapterizeFile(path, options);
          if (result) done.push({ path, ...result });
        } catch (error) {
          // One malformed book must not stop the rest of the shelf.
          console.error(`chapterize: ${basename(path)}: ${error.message}`);
        }
      }
    }
  };
  await walk(dir, 2);
  return done;
}

// ----------------------------------------------------------------- cli

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const targets = process.argv.slice(2);
  if (!targets.length) {
    console.error("usage: chapterize.mjs <book.epub|directory> ...");
    process.exit(2);
  }
  let total = 0;
  for (const target of targets) {
    const info = await stat(target).catch(() => null);
    if (!info) {
      console.error(`chapterize: no such path: ${target}`);
      continue;
    }
    const done = info.isDirectory()
      ? await chapterizeDir(target)
      : [await chapterizeFile(target)].filter(Boolean).map((r) => ({ path: target, ...r }));
    for (const r of done) {
      console.log(`    split ${basename(r.path)}: ${r.resources} resource(s) -> ${r.chapters} chapters`);
      total += 1;
    }
  }
  console.log(`==> chapterized ${total} book(s)`);
}
