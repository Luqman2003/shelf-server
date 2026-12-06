// Backing up club.db.
//
// This is the one thing in Shelf that cannot be fetched again. A book
// can be re-downloaded from its source; a conversation about chapter
// forty cannot be re-downloaded from anywhere. Everything else on the
// box is a cache of somebody else's data, and this file is not.
//
// `VACUUM INTO` rather than a file copy. SQLite in WAL mode keeps
// recent commits in `club.db-wal` and not in `club.db`, so copying the
// one file gives you a database that is missing whatever happened
// since the last checkpoint — which, on a quiet server, can be all of
// it. VACUUM INTO asks SQLite for a consistent snapshot of the whole
// database as one file, while the service keeps serving.
//
// Written by the club service itself rather than by a cron job on the
// host: a backup is only correct if it is taken through SQLite, and
// the process that already has the handle is the one that can.

import { mkdir, readdir, unlink, stat, copyFile, rm, constants } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/// `club-20261130-031500.db`. Sortable as a string, which is what the
/// pruning relies on, and readable by whoever has to restore it at
/// some unhappy moment later.
const PATTERN = /^club-\d{8}-\d{6}\.db$/;

function stamp(at = new Date()) {
  const pad = (n, width = 2) => String(n).padStart(width, "0");
  return (
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  );
}

/// Opens the file that was just written and asks SQLite whether it is
/// a database.
///
/// A backup nobody has ever read is a guess. This one is cheap — the
/// file is tens of kilobytes — and it catches the failure that matters:
/// a snapshot that was written to a full disk and is half a database.
function verify(file) {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const result = copy.prepare("PRAGMA integrity_check").get();
    const verdict = result?.integrity_check ?? Object.values(result ?? {})[0];
    if (verdict !== "ok") throw new Error(`integrity_check said: ${verdict}`);
    // Not a count worth checking against anything — a brand new club
    // has no members — but it does prove the schema came across and
    // the tables can be read.
    copy.prepare("SELECT COUNT(*) AS n FROM member").get();
  } finally {
    copy.close();
  }
}

/// Deletes all but the newest `keep` backups, and says how many went.
async function prune(dir, keep) {
  const files = (await readdir(dir)).filter((name) => PATTERN.test(name)).sort();
  const doomed = files.slice(0, Math.max(files.length - keep, 0));
  for (const name of doomed) {
    await unlink(join(dir, name)).catch(() => {});
  }
  return doomed.length;
}

/// When the newest backup was taken, or null if there are none.
async function newest(dir) {
  let files;
  try {
    files = (await readdir(dir)).filter((name) => PATTERN.test(name)).sort();
  } catch {
    return null;
  }
  const last = files.at(-1);
  if (!last) return null;
  return (await stat(join(dir, last)).catch(() => null))?.mtimeMs ?? null;
}

/// Copies the photos and videos posted in comments beside the database
/// snapshots, into `<dir>/media`.
///
/// A mirror rather than a snapshot per backup. Files are named by id
/// and never change, so only new ones are copied, and a run is cheap.
/// One deleted from a group — a comment deleted, a group disbanded —
/// is deleted here too: the backup holds what the groups hold now, so
/// an older database restored from it may point at a few photos that
/// were taken back since. Deleting is always someone's decision here,
/// never an accident of the service, which is what makes that fair.
export async function mirrorMedia(from, to) {
  let copied = 0;
  let removed = 0;
  const safe = (name) => /^[A-Za-z0-9_-]+$/.test(name);
  const list = async (path) => (await readdir(path).catch(() => [])).filter(safe);

  // A media folder that cannot be read is an accident — deleted by
  // hand, or MEDIA_DIR pointed somewhere else — not anyone's decision,
  // and the mirror is what is left to recover from. Take nothing out of
  // it then; the next run with the folder back carries on as before.
  if (!(await readdir(from).then(() => true, () => false))) return { copied, removed };

  for (const club of await list(from)) {
    await mkdir(join(to, club), { recursive: true });
    const have = new Set(await list(join(to, club)));
    for (const name of await list(join(from, club))) {
      if (have.has(name)) continue;
      await copyFile(join(from, club, name), join(to, club, name), constants.COPYFILE_EXCL).catch(() => {});
      copied++;
    }
  }
  const live = new Set(await list(from));
  for (const club of await list(to)) {
    if (!live.has(club)) {
      await rm(join(to, club), { recursive: true, force: true });
      removed++;
      continue;
    }
    const keep = new Set(await list(join(from, club)));
    for (const name of await list(join(to, club))) {
      if (!keep.has(name)) {
        await unlink(join(to, club, name)).catch(() => {});
        removed++;
      }
    }
  }
  return { copied, removed };
}

/// Takes one backup now. Throws if it could not be written or read back.
export async function backupNow(db, { dir, keep, mediaDir }) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `club-${stamp()}.db`);

  // A parameter would be tidier, but VACUUM is not a statement every
  // SQLite binding will prepare. The path is built here, from a
  // timestamp, so there is nothing in it to escape but the quote.
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);

  try {
    verify(file);
  } catch (error) {
    // A file that is not a database is worse than no file: it is the
    // one you would reach for.
    await unlink(file).catch(() => {});
    throw error;
  }

  const pruned = await prune(dir, keep);
  const media = mediaDir ? await mirrorMedia(mediaDir, join(dir, "media")) : null;
  return { file, pruned, media };
}

/// Starts the backup loop and returns a handle that stops it.
///
/// The first backup is taken at startup unless there is already a
/// recent one, which is the case that matters on a box that reboots
/// nightly or a container that is restarting: without the check, every
/// restart writes a backup and `keep` restarts push out every real one.
export function startBackups(db, {
  dir,
  keep = 14,
  intervalHours = 24,
  mediaDir,
  log = console.log,
  warn = console.error,
} = {}) {
  if (intervalHours <= 0) {
    log("backups: disabled (BACKUP_INTERVAL_HOURS=0)");
    return { stop() {} };
  }

  const intervalMs = intervalHours * 3600_000;

  const run = async (why) => {
    try {
      const { file, pruned, media } = await backupNow(db, { dir, keep, mediaDir });
      const mediaNote = media && (media.copied || media.removed) ? `, media +${media.copied} -${media.removed}` : "";
      log(`backup: ${file}${pruned ? ` (pruned ${pruned})` : ""}${mediaNote} [${why}]`);
    } catch (error) {
      // Never fatal. A server that will not serve because it could not
      // back up is a worse outcome than one that serves and complains.
      warn(`backup failed: ${error.message}`);
    }
  };

  const timer = setInterval(() => run("scheduled"), intervalMs);
  // So this never keeps the process alive on its own.
  timer.unref?.();

  (async () => {
    const last = await newest(dir);
    if (last !== null && Date.now() - last < intervalMs) {
      log(`backups: every ${intervalHours}h, keeping ${keep} (last one is recent)`);
      return;
    }
    log(`backups: every ${intervalHours}h, keeping ${keep}, in ${dir}`);
    await run("startup");
  })();

  return { stop() { clearInterval(timer); } };
}
