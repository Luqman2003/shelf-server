#!/usr/bin/env node
// Shelf — record in each EPUB which source it came from.
//
// A downloaded book carries its title and nothing about where the words
// came from. That is fine for reading and useless for anything shared:
// two people can both hold "Classroom of the Elite" and be reading
// different translations, in which case no passage in one exists in the
// other. Any feature that points at a passage across devices — a shared
// highlight, a comment, a book club — first has to agree on which text
// is being pointed at.
//
// The pipeline already has that identity: the `plugin:path` ref in
// library.txt, which names the source and the novel, and therefore the
// words. This writes it into the book so the app can read it back.
//
// `<dc:source>` would have been the obvious home — its Dublin Core
// definition is "a related resource from which the described resource
// is derived". The CLI already uses it, for the novel's web address,
// and an earlier version of this quietly overwrote that. Destroying the
// generator's own provenance to record our own is not a trade worth
// making, so this declares a vocabulary of its own instead.
//
// EPUB 3 allows that through a `prefix` attribute on `<package>`, and
// Readium resolves properties against the prefixes a package declares,
// so the ref surfaces at
// `metadata.otherMetadata["<NS>source-ref"]` and `dc:source` is left
// exactly as the CLI wrote it.

import { readFile, writeFile, rename, stat } from "node:fs/promises";
import { basename } from "node:path";
import { spawn } from "node:child_process";
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";

const escapeXML = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const attr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;

/// The vocabulary this writes into. A URI here is a name, not an
/// address — nothing fetches it — but it should be one nobody else will
/// claim, so it points at the repository that defines the meaning.
export const NS = "https://github.com/Luqman2003/shelf-server/ns#";
const PREFIX = "shelf";
const PROPERTY = `${PREFIX}:source-ref`;

/// Writes `ref` into one EPUB's package document.
///
/// Returns null when the book already carries that exact ref, so this
/// is safe to run after every sync.
export function stamp(buffer, ref) {
  const files = unzipSync(new Uint8Array(buffer));

  const container = files["META-INF/container.xml"];
  if (!container) return null;
  const opfPath = attr(strFromU8(container).match(/<rootfile\b[^>]*>/)?.[0] ?? "", "full-path");
  if (!opfPath || !files[opfPath]) return null;

  let opf = strFromU8(files[opfPath]);

  const existing = opf.match(
    new RegExp(`<meta\\b[^>]*property="${PROPERTY}"[^>]*>([\\s\\S]*?)</meta>`)
  );
  if (existing && existing[1].trim() === ref) return null;

  const element = `<meta property="${PROPERTY}">${escapeXML(ref)}</meta>`;
  if (existing) {
    opf = opf.replace(existing[0], element);
  } else if (/<\/metadata>/.test(opf)) {
    opf = opf.replace(/<\/metadata>/, `${element}</metadata>`);
  } else {
    return null;
  }

  // The property above means nothing without the package declaring what
  // `shelf:` stands for. Appended to any prefixes already there rather
  // than replacing them, since a package may declare several and they
  // are separated by whitespace.
  const pkg = opf.match(/<package\b[^>]*>/)?.[0];
  if (!pkg) return null;
  if (!pkg.includes(NS)) {
    const declared = attr(pkg, "prefix");
    const updated = declared
      ? pkg.replace(/\bprefix="[^"]*"/, `prefix="${escapeXML(`${declared.trim()} ${PREFIX}: ${NS}`)}"`)
      : pkg.replace(/>$/, ` prefix="${escapeXML(`${PREFIX}: ${NS}`)}">`);
    opf = opf.replace(pkg, updated);
  }

  files[opfPath] = strToU8(opf);

  // `mimetype` first and stored, per OCF; fflate keeps insertion order.
  const ordered = {};
  if (files["mimetype"]) ordered["mimetype"] = [files["mimetype"], { level: 0 }];
  for (const [name, data] of Object.entries(files)) {
    if (name !== "mimetype") ordered[name] = data;
  }

  return { buffer: Buffer.from(zipSync(ordered)), ref };
}

/// Rewrites one EPUB in place, through a temporary file.
export async function stampFile(path, ref) {
  const result = stamp(await readFile(path), ref);
  if (!result) return null;
  const temp = `${path}.stamping`;
  await writeFile(temp, result.buffer);
  await rename(temp, path);
  return result;
}

/// Asks the CLI which novels it has and where it wrote them.
///
/// This is the only authoritative mapping from a ref to a file. Titles
/// cannot be matched on — the EPUB is named after the novel, and two
/// sources can carry the same novel under the same name, which is the
/// very case this exists to tell apart.
///
/// The CLI keeps that library under XDG_DATA_HOME. Called without the
/// pipeline's environment it answers `[]` rather than failing, so a
/// caller that does not pass the environment through quietly stamps
/// nothing.
export function readLibrary({ bin, env = process.env, timeoutMs = 60_000 } = {}) {
  const command = bin ? [bin] : ["npx", "-y", "@lnreader/cli@latest"];
  return new Promise((resolve) => {
    const child = spawn(command[0], [...command.slice(1), "list", "--json"], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out);
        resolve(Array.isArray(parsed) ? parsed : []);
      } catch {
        resolve([]);
      }
    });
  });
}

/// Where a novel's EPUB actually is.
///
/// `outputs` records where the CLI last wrote a file, and `outDir`
/// where it will write next. They disagree after a novel is re-pointed
/// at a new directory, because that is only recorded when something
/// rebuilds the book. When the file is sitting in `outDir`, that is the
/// one this novel owns.
async function resolveOutput(novel, file) {
  const outDir = novel.options?.outDir;
  if (!outDir || posixDirname(file) === outDir) return file;
  const moved = `${outDir}/${file.split("/").pop()}`;
  return (await stat(moved).catch(() => null)) ? moved : file;
}

const posixDirname = (p) => p.slice(0, p.lastIndexOf("/"));

/// Stamps every book the CLI knows about.
///
/// A file two novels both claim is left alone. Two sources carrying the
/// same title write the same filename and overwrite each other, so the
/// file's contents are whichever source ran last — and writing either
/// ref into it would assert something nothing here can check. An
/// unlabelled book is recoverable; a confidently mislabelled one is the
/// bug this whole mechanism exists to prevent.
export async function stampAll(options = {}) {
  const library = options.library ?? (await readLibrary(options));
  const done = [];

  const claims = new Map();
  for (const novel of library) {
    if (!novel?.pluginId || !novel?.path) continue;
    const ref = `${novel.pluginId}:${novel.path}`;
    for (const output of novel.outputs ?? []) {
      if (!output?.file) continue;
      const file = await resolveOutput(novel, output.file);
      claims.set(file, (claims.get(file) ?? new Set()).add(ref));
    }
  }
  const contested = new Set(
    [...claims].filter(([, refs]) => refs.size > 1).map(([file]) => file)
  );
  for (const file of contested) {
    console.error(
      `stamp: ${basename(file)} is claimed by ${[...claims.get(file)].join(" and ")} — not stamped`
    );
  }

  for (const novel of library) {
    if (!novel?.pluginId || !novel?.path) continue;
    const ref = `${novel.pluginId}:${novel.path}`;

    for (const output of novel.outputs ?? []) {
      if (!output?.file) continue;
      const file = await resolveOutput(novel, output.file);
      if (!file.toLowerCase().endsWith(".epub")) continue;
      if (contested.has(file)) continue;
      if (!(await stat(file).catch(() => null))) continue;
      try {
        const result = await stampFile(file, ref);
        if (result) done.push({ path: file, ref });
      } catch (error) {
        // One unreadable book must not stop the rest of the shelf.
        console.error(`stamp: ${basename(file)}: ${error.message}`);
      }
    }
  }

  return done;
}

// ----------------------------------------------------------------- cli

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const done = await stampAll({ bin: process.env.LNREADER_BIN });
  for (const r of done) {
    console.log(`    stamped ${basename(r.path)}: ${r.ref}`);
  }
  console.log(`==> stamped ${done.length} book(s)`);
}
