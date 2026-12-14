// Fills the demo server and keeps it filled.
//
// A reviewer is told to try everything, and one of the things the app
// offers is deleting your own login. The next reviewer still needs it,
// so this checks every minute and puts back what is missing. It uses the
// server's own API for all of it, as a person would.

import { readFile, writeFile, rename } from "node:fs/promises";
import { prepare, anchorFor, novelPath, novelRef, NOVELS, COMIC } from "./content.mjs";

const SERVER = process.env.SERVER || "http://caddy";
const BASE_URL = process.env.BASE_URL;
const USER = "reviewer";
const PASSWORD = process.env.DEMO_PASSWORD;
const STATE = "/state/state.json";
const NOTES = "/state/review-notes.txt";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => console.log(line);
const basic = (user, password) => "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
const host = basic("host", process.env.ADMIN_PASSWORD);

async function call(method, path, { auth, token, body } = {}) {
  const res = await fetch(SERVER + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(auth || token ? { authorization: auth ?? `Bearer ${token}` } : {}),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}

async function must(...args) {
  const answer = await call(...args);
  if (answer.status >= 300) throw new Error(`${args[0]} ${args[1]}: ${answer.status} ${answer.text.slice(0, 200)}`);
  return answer.body;
}

async function save(path, text) {
  await writeFile(`${path}.part`, text, { mode: 0o600 });
  await rename(`${path}.part`, path);
}

// ---- the login

async function keepLogin() {
  const me = await call("GET", "/club/accounts/me", { auth: basic(USER, PASSWORD) });
  if (me.status === 200) return;
  if (me.status !== 401) throw new Error(`checking the login: ${me.status}`);
  // Asked for and approved, rather than made by the admin, because only
  // asking lets the password be one chosen beforehand: the one already
  // written in the review notes.
  const { id } = await must("POST", "/club/access", { body: { name: USER, password: PASSWORD } });
  await must("POST", `/club/accounts/requests/${id}/approve`, { auth: host });
  log("put the reviewer's login back");
}

// ---- the reading group

const TALK = [
  {
    quote: "without pictures or conversations?",
    by: "Maya", says: "Alice judging a book by its cover in the very first paragraph. Relatable.",
    then: [["Tom", "And then the author gives her forty-two pictures."]],
  },
  {
    quote: "burning with curiosity, she ran across the field after it",
    by: "Tom", says: "No plan at all, and it has not been one page.",
    then: [["Ines", "That is the whole book, really."], ["Maya", "Every chapter starts this way if you look for it."]],
  },
  {
    quote: "Curiouser and curiouser!",
    by: "Ines", says: "I had no idea this is where the phrase comes from.",
    then: [],
  },
];

/// The cover the catalog has for a title. Waits for it: the catalog
/// notices a new file some seconds after it lands, and this usually runs
/// right behind the download.
async function coverOf(title) {
  for (let i = 0; i < 20; i++) {
    const feed = await call("GET", `/opds/search?q=${encodeURIComponent(title)}`, { auth: host });
    const link = feed.text.match(/<link[^>]*rel="http:\/\/opds-spec\.org\/image"[^>]*>/)?.[0];
    const href = link?.match(/href="([^"]+)"/)?.[1];
    if (href) return new URL(href.replaceAll("&amp;", "&"), BASE_URL).toString();
    await wait(3000);
  }
  throw new Error(`the catalog never listed ${title}`);
}

async function makeGroup() {
  const made = await must("POST", "/club/clubs", { auth: host, body: { name: "Sunday Readers", displayName: "Maya", memberColor: 2, color: 4 } });
  const group = made.club.id;
  const people = { Maya: made.token };
  const invite = await must("POST", `/club/clubs/${group}/invites`, { token: made.token, body: { uses: 2, expiresInHours: 1 } });
  for (const [name, color] of [["Tom", 5], ["Ines", 1]]) {
    people[name] = (await must("POST", "/club/join", { body: { code: invite.code, displayName: name, color } })).token;
  }

  const alice = NOVELS[0];
  const addBook = async (book) =>
    (await must("POST", `/club/clubs/${group}/books`, { token: people.Maya, body: { ...book, coverURL: await coverOf(book.title) } })).book.id;
  const novel = await addBook({ sourceRef: novelRef(alice.id), title: alice.title, author: alice.author });
  const comic = await addBook({ sourceRef: COMIC.ref, title: COMIC.title, author: COMIC.author });
  for (const [name, far] of [["Maya", 0.42], ["Tom", 0.31], ["Ines", 0.18]]) {
    for (const book of [novel, comic]) {
      await must("POST", `/club/books/${book}/readers`, { token: people[name] });
      await must("PUT", `/club/books/${book}/progress`, { token: people[name], body: { progress: far } });
    }
  }

  const epub = await readFile(novelPath(alice));
  const say = async (by, bookId, anchor, text, then) => {
    const { thread } = await must("POST", `/club/clubs/${group}/threads`, { token: people[by], body: { bookId, body: text, anchor } });
    for (const [name, reply] of then) {
      await must("POST", `/club/threads/${thread.id}/comments`, { token: people[name], body: { body: reply } });
    }
  };
  for (const t of TALK) await say(t.by, novel, anchorFor(epub, t.quote), t.says, t.then);
  await say("Tom", comic, { page: 0, chapter: 1, progression: 0 }, "Drawn for a newspaper in 1905. Look at that last panel.",
    [["Maya", "He falls out of bed at the end of every single one."]]);

  log("made the reading group");
  return { group, host: people.Maya };
}

async function keepGroup(state) {
  // The group's covers carry the address they were made at, and would
  // go on pointing there.
  if (state.group && state.base !== BASE_URL) {
    await call("DELETE", `/club/clubs/${state.group}`, { token: state.host });
    log("the address changed, so the reading group and its invite code do too");
    state = {};
  }
  if (state.group) {
    const there = await call("GET", `/club/clubs/${state.group}`, { token: state.host });
    if (there.status !== 200 && there.status !== 401) throw new Error(`checking the group: ${there.status}`);
    if (there.status === 401) state = {};
  }
  if (!state.group) state = { ...(await makeGroup()), base: BASE_URL };

  const invite = state.invite && (await call("POST", "/club/join/preview", { body: { code: state.invite } }));
  if (invite && ![200, 404, 410].includes(invite.status)) throw new Error(`checking the invite: ${invite.status}`);
  if (invite?.status !== 200) {
    const made = await must("POST", `/club/clubs/${state.group}/invites`, { token: state.host, body: { uses: 50, expiresInHours: 0, replace: true } });
    if (state.invite) log("THE INVITE CODE CHANGED: update the App Review notes");
    state.invite = made.code;
  }
  return state;
}

// ---- what App Review is told

const notes = (invite) => `Shelf is a reader for a library you host yourself, like Jellyfin is for
video. It comes with no books. This is a demo server to try it with.

SIGN IN
  1. On the first screen choose "With others", so that Groups shows. Then
     Continue, and Start reading.
  2. Discover > Connect a source, and type it in:
     Address:   ${BASE_URL}
     Username:  ${USER}
     Password:  ${PASSWORD}

READ
  3. Discover shows the server's books. Add "Alice's Adventures in
     Wonderland" and open it from the Shelf tab.
  4. "Little Nemo in Slumberland" is a comic, read page by page from the
     server.

READ TOGETHER
  5. Groups > Join with a code
     Host's server:  ${BASE_URL.replace(/^https?:\/\//, "")}
     Invite code:    ${invite}
     Tick "I understand what the host can see", then on the next step
     "I agree to the posting rules".
  6. Open Alice from the group and go to Chapter I. The marked words have
     comments: tap them to read and answer. Select any other words to
     comment on them.
  7. Press and hold a comment to report it or block its writer. To unblock
     them, or to block or report someone else, tap the people button at the
     top of the group, then … by the name.

DELETE AN ACCOUNT
  8. A login belongs to the server, not to us. Settings > Sources > Edit
     has "Delete my login". This demo makes the same login again within
     about a minute.

THE BOOKS
  All in the public domain in the United States.
${NOVELS.map((b) => `  ${b.title}: https://www.gutenberg.org/ebooks/${b.id}`).join("\n")}
  ${COMIC.title} (1905):
  https://commons.wikimedia.org/wiki/Category:Little_Nemo_in_Slumberland,_1905

The app does not look for books on the internet or sell them. It shows
what is on the server a person chooses to connect to.
`;

// ---- the round

async function round() {
  await prepare(log);
  await keepLogin();
  const before = await readFile(STATE, "utf8").then(JSON.parse, () => ({}));
  const state = await keepGroup({ ...before });
  if (JSON.stringify(state) !== JSON.stringify(before)) await save(STATE, JSON.stringify(state));
  await save(NOTES, notes(state.invite));
}

for (let last = "", pause; ; await wait(pause * 1000)) {
  try {
    await round();
    if (last !== "ready") log("ready");
    last = "ready";
    pause = 60;
  } catch (e) {
    // Said once, not every few seconds while the others start up.
    if (last !== e.message) console.error(e.message);
    last = e.message;
    pause = e.waitSeconds ?? 5;
  }
}
