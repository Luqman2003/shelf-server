#!/usr/bin/env node
// Shelf — end-to-end check of the club service.
//
// Runs the real server against a throwaway database and drives it over
// HTTP, so what is tested is what a phone would actually get: status
// codes, tokens, and the refusals. No mocks.
//
//   node club/test.mjs

import { spawn } from "node:child_process";
import { Agent, createServer, request } from "node:http";
import { mkdtemp, rm, readdir, mkdir, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { backupNow, mirrorMedia } from "./backup.mjs";
import { createFilter } from "./words.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ADMIN = { user: "shelf", pass: "test-password-not-a-real-one" };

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

const basic = "Basic " + Buffer.from(`${ADMIN.user}:${ADMIN.pass}`).toString("base64");
const basicFor = (user, pass) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");

async function call(base, method, path, { token, body, auth, headers: extra } = {}) {
  const headers = { "content-type": "application/json", ...(extra ?? {}) };
  if (auth) headers.authorization = auth;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json };
}

/// Sends a body in two parts with a wait between, then a second request
/// on the same connection, and answers with both statuses. A phone sends
/// a large file this way, and fetch, which hands it all over at once,
/// never shows what a server does with the half that comes later.
async function sendSlowly(base, method, path, auth, bytes) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const url = new URL(base + path);
  const ask = (method, path, headers, parts) =>
    new Promise((resolve) => {
      const req = request({ host: url.hostname, port: url.port, path, method, agent, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", (e) => resolve(e.code));
      const [first, rest] = parts;
      if (!rest) return req.end();
      req.write(first);
      setTimeout(() => req.end(rest), 60);
    });
  const cut = Math.floor(bytes.length * 0.7);
  const first = await ask(method, url.pathname, { "content-type": "application/json", authorization: auth },
    [bytes.subarray(0, cut), bytes.subarray(cut)]);
  const next = await ask("GET", "/healthz", {}, []);
  agent.destroy();
  return { first, next };
}

/// Sends raw bytes, the way the app uploads a photo.
async function upload(base, path, token, bytes, type = "application/octet-stream") {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": type },
    body: bytes,
  });
  let json = {};
  try {
    json = JSON.parse(await res.text());
  } catch {}
  return { status: res.status, body: json };
}

/// A stand-in for Giphy, so the tests never call the real one. It
/// insists on the key, and records what it was asked.
function fakeGiphy() {
  const asked = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    asked.push(url.pathname + url.search);
    if (url.pathname === "/v1/gifs/search" || url.pathname === "/v1/gifs/trending") {
      if (url.searchParams.get("api_key") !== "test-giphy-key") {
        res.writeHead(401);
        return res.end();
      }
      const body = JSON.stringify({
        data: [
          { id: "abc123XYZ", title: "a wave", images: { fixed_width: { width: "200", height: "150", url: "https://media.giphy.com/x" } } },
          { id: "bad id!", title: "skipped", images: {} },
        ],
        pagination: { total_count: 1, count: 2, offset: 0 },
      });
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(body);
    }
    if (url.pathname === "/media/abc123XYZ/200w.gif") {
      res.writeHead(200, { "content-type": "image/gif" });
      return res.end(Buffer.from("GIF89a-not-really-a-gif-but-close"));
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, asked, base: `http://127.0.0.1:${server.address().port}` })));
}

/// The smallest files that look like what a phone sends.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 7)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(80, 3)]);

const main = async () => {
  const giphy = await fakeGiphy();
  const dir = await mkdtemp(join(tmpdir(), "shelf-club-"));
  const port = 3100 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const authPort = port + 1000;
  const authBase = `http://127.0.0.1:${authPort}`;

  const child = spawn(process.execPath, [join(HERE, "server.mjs")], {
    env: {
      ...process.env,
      CLUB_PORT: String(port),
      AUTH_PORT: String(authPort),
      CLUB_HOST: "127.0.0.1",
      CLUB_DB: join(dir, "club.db"),
      ADMIN_USERNAME: ADMIN.user,
      ADMIN_PASSWORD: ADMIN.pass,
      BACKUP_DIR: join(dir, "backups"),
      BACKUP_KEEP: "3",
      MEDIA_MAX_MB: "1",
      GIPHY_API_KEY: "test-giphy-key",
      BLOCKED_WORDS: "zorbix, snape dies",
      GIPHY_API_BASE: giphy.base,
      GIPHY_MEDIA_BASE: giphy.base,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => {
    const line = String(d).trim();
    if (line && !line.includes("ExperimentalWarning") && !line.startsWith("(Use ")) {
      console.log(`  [server] ${line}`);
    }
  });

  // Wait for it to answer rather than guessing at a sleep.
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(base + "/healthz");
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  try {
    const health = await call(base, "GET", "/healthz");
    check("healthz answers", health.status === 200);

    // --- creating a club ------------------------------------------
    const noAuth = await call(base, "POST", "/clubs", {
      body: { name: "x", sourceRef: "a:b" },
    });
    check("club creation needs a login", noAuth.status === 401, `got ${noAuth.status}`);

    const badRef = await call(base, "POST", "/clubs", {
      auth: basic,
      body: { name: "Elite Readers", sourceRef: "not a ref" },
    });
    check("a malformed sourceRef is refused", badRef.status === 400, `got ${badRef.status}`);

    const created = await call(base, "POST", "/clubs", {
      auth: basic,
      body: { name: "Elite Readers", sourceRef: "cotereader:/novel/cote", displayName: "Luqman" },
    });
    check("club is created", created.status === 201, `got ${created.status}`);
    check("owner gets a token", typeof created.body.token === "string" && created.body.token.length > 20);
    const clubId = created.body.club?.id;
    const ownerToken = created.body.token;

    // --- invites ---------------------------------------------------
    const strangerInvite = await call(base, "POST", `/clubs/${clubId}/invites`, {
      token: "not-a-real-token",
      body: {},
    });
    check("a bad token cannot invite", strangerInvite.status === 401, `got ${strangerInvite.status}`);

    const invited = await call(base, "POST", `/clubs/${clubId}/invites`, {
      token: ownerToken,
      body: { uses: 2, expiresInHours: 1 },
    });
    check("owner mints an invite", invited.status === 201, `got ${invited.status}`);
    const code = invited.body.code;
    check("code is six letters and numbers", /^[A-Z2-9]{6}$/.test(code || ""), code);
    check("code avoids confusable characters", !/[O0I1L]/.test(code || ""), code);

    // --- joining ---------------------------------------------------
    const wrongCode = await call(base, "POST", "/join", {
      body: { code: "AAAA-BBBB-CCCC", displayName: "Nobody" },
    });
    check("an unknown code is refused", wrongCode.status === 404, `got ${wrongCode.status}`);

    const noName = await call(base, "POST", "/join", { body: { code } });
    check("a display name is required", noName.status === 400, `got ${noName.status}`);

    const joined = await call(base, "POST", "/join", {
      body: { code, displayName: "Friend" },
    });
    check("member joins", joined.status === 201, `got ${joined.status}`);
    check(
      "join returns the sourceRef so the app can check the library",
      joined.body.club?.sourceRef === "cotereader:/novel/cote",
      JSON.stringify(joined.body.club)
    );
    const memberToken = joined.body.token;
    check("member token differs from the owner's", memberToken !== ownerToken);

    // --- what a member can and cannot do ---------------------------
    const me = await call(base, "GET", "/me", { token: memberToken });
    check("member identifies as themselves", me.body.member?.displayName === "Friend");
    check("member is not the owner", me.body.member?.role === "member", me.body.member?.role);

    const memberInvite = await call(base, "POST", `/clubs/${clubId}/invites`, {
      token: memberToken,
      body: {},
    });
    check("a plain member cannot invite", memberInvite.status === 403, `got ${memberInvite.status}`);

    const roster = await call(base, "GET", `/clubs/${clubId}`, { token: memberToken });
    check("roster lists both people", roster.body.members?.length === 2, JSON.stringify(roster.body.members));
    check(
      "roster exposes display names only, never tokens",
      JSON.stringify(roster.body).includes("Friend") && !JSON.stringify(roster.body).includes(memberToken)
    );

    // --- invite exhaustion -----------------------------------------
    const second = await call(base, "POST", "/join", { body: { code, displayName: "Second" } });
    check("second use of a 2-use invite works", second.status === 201, `got ${second.status}`);
    const third = await call(base, "POST", "/join", { body: { code, displayName: "Third" } });
    check("third use is refused", third.status === 410, `got ${third.status}`);

    // --- leaving actually leaves -----------------------------------
    const beforeLeave = await call(base, "GET", `/clubs/${clubId}`, { token: ownerToken });
    const countBefore = beforeLeave.body.members?.length ?? 0;

    const left = await call(base, "DELETE", `/clubs/${clubId}/membership`, { token: memberToken });
    check("a member can leave", left.status === 200, `got ${left.status}`);

    const afterLeave = await call(base, "GET", `/clubs/${clubId}`, { token: ownerToken });
    check(
      "the roster drops them",
      (afterLeave.body.members?.length ?? 0) === countBefore - 1,
      `${countBefore} -> ${afterLeave.body.members?.length}`
    );

    const ghost = await call(base, "GET", "/me", { token: memberToken });
    check("their token stops working", ghost.status === 401, `got ${ghost.status}`);

    const ownerOut = await call(base, "DELETE", `/clubs/${clubId}/membership`, { token: ownerToken });
    check(
      "the owner cannot abandon a club with members in it",
      ownerOut.status === 409,
      `got ${ownerOut.status}`
    );

    // --- threads on passages ---------------------------------------
    // A fresh invite: the one above was minted with two uses and both
    // are spent by the exhaustion checks.
    const freshInvite = await call(base, "POST", `/clubs/${clubId}/invites`, {
      token: ownerToken,
      body: { uses: 1 },
    });
    const rejoin = await call(base, "POST", "/join", {
      body: { code: freshInvite.body.code, displayName: "Reader" },
    });
    check("a second reader joins", rejoin.status === 201, `got ${rejoin.status}`);
    const readerToken = rejoin.body.token;

    const noAnchor = await call(base, "POST", `/clubs/${clubId}/threads`, {
      token: ownerToken,
      body: { body: "thoughts" },
    });
    check("a thread needs a passage to point at", noAnchor.status === 400, `got ${noAnchor.status}`);

    const anchor = {
      exact: "Ayanokōji said nothing.",
      before: "The room fell quiet. ",
      after: " Horikita frowned.",
      chapterTitle: "V1 Chapter 2",
      progression: 0.31,
    };
    const made = await call(base, "POST", `/clubs/${clubId}/threads`, {
      token: ownerToken,
      body: { anchor, body: "This line is the whole character." },
    });
    check("a thread is created", made.status === 201, `got ${made.status}`);
    const threadId = made.body.thread?.id;
    check(
      "the anchor comes back exactly as written",
      made.body.thread?.anchor?.exact === anchor.exact
        && made.body.thread?.anchor?.before === anchor.before
        && made.body.thread?.anchor?.progression === anchor.progression,
      JSON.stringify(made.body.thread?.anchor)
    );
    check(
      "the first comment is attributed by name",
      made.body.thread?.comments?.[0]?.author === "Luqman",
      JSON.stringify(made.body.thread?.comments)
    );

    const replied = await call(base, "POST", `/threads/${threadId}/comments`, {
      token: readerToken,
      body: { body: "Agreed, and it pays off in volume 4." },
    });
    check("another member can reply", replied.status === 201, `got ${replied.status}`);
    check("the thread carries both", replied.body.thread?.comments?.length === 2);

    const listed = await call(base, "GET", `/clubs/${clubId}/threads`, { token: readerToken });
    check("threads come back for the whole book at once", listed.body.threads?.length === 1);

    const outsider = await call(base, "GET", `/clubs/${clubId}/threads`, { token: "nope" });
    check("a stranger cannot read them", outsider.status === 401, `got ${outsider.status}`);

    const theirComment = replied.body.thread.comments.find((c) => c.author === "Reader");
    const notYours = await call(base, "DELETE", `/comments/${theirComment.id}`, { token: ownerToken });
    check("the owner cannot delete someone else's words", notYours.status === 403, `got ${notYours.status}`);

    const mine = await call(base, "DELETE", `/comments/${theirComment.id}`, { token: readerToken });
    check("you can delete your own", mine.status === 200, `got ${mine.status}`);

    const afterDelete = await call(base, "GET", `/clubs/${clubId}/threads`, { token: ownerToken });
    check("the thread survives while a comment remains", afterDelete.body.threads?.length === 1);

    const first = afterDelete.body.threads[0].comments[0];
    await call(base, "DELETE", `/comments/${first.id}`, { token: ownerToken });
    const empty = await call(base, "GET", `/clubs/${clubId}/threads`, { token: ownerToken });
    check("an empty thread goes with its last comment", empty.body.threads?.length === 0,
      JSON.stringify(empty.body.threads));


    // --- editing your own words ------------------------------------
    const forEditing = await call(base, "POST", `/clubs/${clubId}/threads`, {
      token: ownerToken,
      body: { anchor, body: "First thoughts, badly put." },
    });
    const editThread = forEditing.body.thread.id;
    const ownComment = forEditing.body.thread.comments[0];

    check("a new comment is not marked as edited", ownComment.editedAt === null,
      JSON.stringify(ownComment));
    check("your own comment is marked yours", ownComment.mine === true,
      JSON.stringify(ownComment));

    const secondReply = await call(base, "POST", `/threads/${editThread}/comments`, {
      token: second.body.token,
      body: { body: "I read it the other way round." },
    });
    check("a third member can reply", secondReply.status === 201, `got ${secondReply.status}`);
    const secondComment = secondReply.body.thread.comments.find((c) => c.author === "Second");

    const asSeen = await call(base, "GET", `/clubs/${clubId}/threads`, { token: second.body.token });
    const seenThread = asSeen.body.threads.find((t) => t.id === editThread);
    check(
      "mine is per-reader, not per-name",
      seenThread.comments.find((c) => c.author === "Second").mine === true
        && seenThread.comments.find((c) => c.author === "Luqman").mine === false,
      JSON.stringify(seenThread.comments.map((c) => [c.author, c.mine]))
    );

    const strangerEdit = await call(base, "PATCH", `/comments/${secondComment.id}`, {
      token: ownerToken,
      body: { body: "something they did not say" },
    });
    check("the owner cannot edit someone else's words", strangerEdit.status === 403,
      `got ${strangerEdit.status}`);

    const blankEdit = await call(base, "PATCH", `/comments/${ownComment.id}`, {
      token: ownerToken,
      body: { body: "   " },
    });
    check("an edit cannot empty a comment", blankEdit.status === 400, `got ${blankEdit.status}`);

    const edited = await call(base, "PATCH", `/comments/${ownComment.id}`, {
      token: ownerToken,
      body: { body: "Second thoughts, better put." },
    });
    check("you can edit your own", edited.status === 200, `got ${edited.status}`);
    const editedComment = edited.body.thread.comments.find((c) => c.id === ownComment.id);
    check("the new words come back", editedComment.body === "Second thoughts, better put.",
      editedComment.body);
    check("an edit is recorded as one", typeof editedComment.editedAt === "number",
      JSON.stringify(editedComment.editedAt));

    const goneEdit = await call(base, "PATCH", "/comments/doesnotexist", {
      token: ownerToken,
      body: { body: "hello" },
    });
    check("editing a comment that is not there is a 404", goneEdit.status === 404,
      `got ${goneEdit.status}`);

    // --- the owner removes somebody --------------------------------
    const rosterNow = await call(base, "GET", `/clubs/${clubId}`, { token: readerToken });
    check(
      "the roster carries an id for every member",
      rosterNow.body.members.every((m) => typeof m.id === "string" && m.id.length > 0),
      JSON.stringify(rosterNow.body.members)
    );
    check(
      "the roster says which one is you",
      rosterNow.body.members.filter((m) => m.isYou).length === 1
        && rosterNow.body.members.find((m) => m.isYou).displayName === "Reader",
      JSON.stringify(rosterNow.body.members)
    );
    const secondRow = rosterNow.body.members.find((m) => m.displayName === "Second");
    const ownerRow = rosterNow.body.members.find((m) => m.role === "owner");

    const memberRemoves = await call(base, "DELETE", `/clubs/${clubId}/members/${secondRow.id}`, {
      token: readerToken,
    });
    check("a plain member cannot remove anyone", memberRemoves.status === 403,
      `got ${memberRemoves.status}`);

    const selfRemove = await call(base, "DELETE", `/clubs/${clubId}/members/${ownerRow.id}`, {
      token: ownerToken,
    });
    check("the owner cannot remove themselves this way", selfRemove.status === 409,
      `got ${selfRemove.status}`);

    const ghostRemove = await call(base, "DELETE", `/clubs/${clubId}/members/doesnotexist`, {
      token: ownerToken,
    });
    check("removing somebody who is not there is a 404", ghostRemove.status === 404,
      `got ${ghostRemove.status}`);

    // Before they go: they like the owner's comment, the owner answers
    // theirs, and they start a thread of their own.
    await call(base, "PUT", `/comments/${ownComment.id}/like`, { token: second.body.token });
    const answer = await call(base, "POST", `/threads/${editThread}/comments`, {
      token: ownerToken,
      body: { body: "Fair, I see it now.", replyTo: secondComment.id },
    });
    check("the owner can answer them", answer.status === 201, `got ${answer.status}`);
    const answerID = answer.body.thread.comments.find((c) => c.body === "Fair, I see it now.")?.id;
    const theirThread = await call(base, "POST", `/clubs/${clubId}/threads`, {
      token: second.body.token,
      body: { anchor: { href: "ch2.xhtml", exact: "a passage only Second cared about" }, body: "Anyone else?" },
    });
    check("they can start a thread", theirThread.status === 201, `got ${theirThread.status}`);

    const removed = await call(base, "DELETE", `/clubs/${clubId}/members/${secondRow.id}`, {
      token: ownerToken,
    });
    check("the owner removes a member", removed.status === 200, `got ${removed.status}`);
    check("and is told who", removed.body.displayName === "Second", JSON.stringify(removed.body));

    const theirToken = await call(base, "GET", "/me", { token: second.body.token });
    check("a removed member's token stops working", theirToken.status === 401,
      `got ${theirToken.status}`);

    const afterRemoval = await call(base, "GET", `/clubs/${clubId}/threads`, { token: ownerToken });
    const survived = afterRemoval.body.threads.find((t) => t.id === editThread);
    check(
      "their words go with them",
      survived.comments.length === 2 && !survived.comments.some((c) => c.id === secondComment.id),
      JSON.stringify(survived.comments.map((c) => c.author))
    );
    check(
      "nothing is left under 'Someone who left'",
      !survived.comments.some((c) => c.author === "Someone who left"),
      JSON.stringify(survived.comments.map((c) => c.author))
    );
    const keptAnswer = survived.comments.find((c) => c.id === answerID);
    check(
      "an answer to them stays, answering nothing",
      keptAnswer && keptAnswer.replyTo === null,
      JSON.stringify(keptAnswer)
    );
    check(
      "their likes go too",
      survived.comments.find((c) => c.id === ownComment.id)?.likes === 0,
      JSON.stringify(survived.comments.find((c) => c.id === ownComment.id))
    );
    check(
      "a thread only they spoke in goes",
      !afterRemoval.body.threads.some((t) => t.id === theirThread.body.thread?.id),
      JSON.stringify(afterRemoval.body.threads.map((t) => t.id))
    );

    {
      // --- an invite can be looked at before it is used ----------------
      const lc = await call(base, "POST", "/clubs", {
        auth: basic,
        body: { name: "Leavers", displayName: "Hostess", color: 5 },
      });
      const lTok = lc.body.token;
      const lID = lc.body.club.id;
      const inv = await call(base, "POST", `/clubs/${lID}/invites`, { token: lTok, body: { uses: 1 } });

      const peek = await call(base, "POST", "/join/preview", { body: { code: inv.body.code.toLowerCase() } });
      check("an invite can be looked at first", peek.status === 200, `got ${peek.status}`);
      check(
        "it says which group, whose and how big",
        peek.body.club?.name === "Leavers" && peek.body.club?.color === 5
          && peek.body.host === "Hostess" && peek.body.members === 1,
        JSON.stringify(peek.body)
      );
      check("and that the group can have photos", peek.body.photos === true, JSON.stringify(peek.body));
      check(
        "and nothing a stranger could use",
        peek.body.club?.id === undefined && !JSON.stringify(peek.body).includes(lTok),
        JSON.stringify(peek.body)
      );
      const peekBad = await call(base, "POST", "/join/preview", { body: { code: "ZZZZZZ" } });
      check("looking at an unknown code is a 404", peekBad.status === 404, `got ${peekBad.status}`);

      const goer = await call(base, "POST", "/join", { body: { code: inv.body.code, displayName: "Goer" } });
      check("looking used nothing up: the one-use code still joins", goer.status === 201, `got ${goer.status}`);
      const peekSpent = await call(base, "POST", "/join/preview", { body: { code: inv.body.code } });
      check("looking at a used-up code is a 410", peekSpent.status === 410, `got ${peekSpent.status}`);

      // --- leaving takes your words with you -------------------------
      const said = await call(base, "POST", `/clubs/${lID}/threads`, {
        token: lTok,
        body: { anchor: { exact: "It is a truth universally acknowledged" }, body: "Best opening line." },
      });
      const hostSaid = said.body.thread.comments[0].id;
      const goerSaid = await call(base, "POST", `/threads/${said.body.thread.id}/comments`, {
        token: goer.body.token,
        body: { body: "Agreed, and the last line too.", replyTo: hostSaid },
      });
      check("the leaver can reply", goerSaid.status === 201, `got ${goerSaid.status}`);
      await call(base, "PUT", `/comments/${hostSaid}/like`, { token: goer.body.token });
      const goerPhoto = await upload(base, `/clubs/${lID}/media`, goer.body.token, JPEG);
      check("the leaver can upload a photo", goerPhoto.status === 201, `got ${goerPhoto.status}`);

      const goerLeaves = await call(base, "DELETE", `/clubs/${lID}/membership`, { token: goer.body.token });
      check("a member can leave after talking", goerLeaves.status === 200, `got ${goerLeaves.status}`);
      const lAfter = await call(base, "GET", `/clubs/${lID}/threads`, { token: lTok });
      const lThread = lAfter.body.threads.find((t) => t.id === said.body.thread.id);
      check(
        "leaving takes your comments",
        lThread?.comments.length === 1 && lThread.comments[0].id === hostSaid,
        JSON.stringify(lThread?.comments)
      );
      check("and your likes", lThread?.comments[0].likes === 0, JSON.stringify(lThread?.comments[0]));
      const photoGone = await call(base, "GET", `/media/${goerPhoto.body.media?.id}`, { token: lTok });
      check("and your photos", photoGone.status === 404, `got ${photoGone.status}`);

      const lState = await call(base, "GET", `/clubs/${lID}`, { token: lTok });
      check(
        "the server says it does both",
        lState.body.features?.leaversForgotten === true && lState.body.features?.invitePreview === true,
        JSON.stringify(lState.body.features)
      );

      // --- removing somebody retires the codes they could reuse ------
      const shared = await call(base, "POST", `/clubs/${lID}/invites`, { token: lTok, body: { uses: 5 } });
      const stays = await call(base, "POST", "/join", { body: { code: shared.body.code, displayName: "Stays" } });
      const goes = await call(base, "POST", "/join", { body: { code: shared.body.code, displayName: "Goes" } });
      check("two join on one code", stays.status === 201 && goes.status === 201,
        `got ${stays.status} and ${goes.status}`);
      const lRoster = await call(base, "GET", `/clubs/${lID}`, { token: lTok });
      const goesRow = lRoster.body.members.find((m) => m.displayName === "Goes");
      const kicked = await call(base, "DELETE", `/clubs/${lID}/members/${goesRow.id}`, { token: lTok });
      check("the host removes one of them", kicked.status === 200, `got ${kicked.status}`);

      const comeBack = await call(base, "POST", "/join", { body: { code: shared.body.code, displayName: "Goes again" } });
      check("the code they joined with no longer works", comeBack.status === 404, `got ${comeBack.status}`);
      const stillIn = await call(base, "GET", "/me", { token: stays.body.token });
      check("whoever joined on it before stays in", stillIn.status === 200, `got ${stillIn.status}`);
      const fresh = await call(base, "POST", `/clubs/${lID}/invites`, { token: lTok, body: { uses: 5 } });
      const newcomer = await call(base, "POST", "/join", { body: { code: fresh.body.code, displayName: "Newcomer" } });
      check("a new code works", newcomer.status === 201, `got ${newcomer.status}`);
      check(
        "and the server says it retires codes",
        lRoster.body.features?.removalRetiresInvites === true,
        JSON.stringify(lRoster.body.features)
      );
    }

    // --- backups ---------------------------------------------------
    //
    // The service takes one at startup when there is no recent one, so
    // by now there should be exactly one sitting in the directory.
    const backups = (await readdir(join(dir, "backups")).catch(() => []))
      .filter((n) => /^club-\d{8}-\d{6}\.db$/.test(n));
    check("a backup is taken at startup", backups.length === 1, JSON.stringify(backups));

    {
    // --- groups with many books ------------------------------------
    const g = await call(base, "POST", "/clubs", { auth: basic, body: { name: "Lantern Night", displayName: "Host" } });
    check("a group can start with no book", g.status === 201, `got ${g.status}`);
    const gid = g.body.club.id;
    const host = g.body.token;
    const gInvite = await call(base, "POST", `/clubs/${gid}/invites`, { token: host, body: { uses: 3 } });
    const sam = (await call(base, "POST", "/join", { body: { code: gInvite.body.code, displayName: "Sam" } })).body.token;
    const ana = (await call(base, "POST", "/join", { body: { code: gInvite.body.code, displayName: "Ana" } })).body.token;

    const emptyGroup = await call(base, "GET", `/clubs/${gid}`, { token: sam });
    check("an empty group has no books", emptyGroup.body.books.length === 0 && emptyGroup.body.finished.length === 0);
    check("the group says who you are", emptyGroup.body.you.displayName === "Sam" && emptyGroup.body.you.role === "member");

    const sug = await call(base, "POST", `/clubs/${gid}/books`, {
      token: sam, body: { sourceRef: "lnreader:harbor-lights", title: "Harbor Lights", author: "Aiko Mori" },
    });
    check("a member can suggest a book", sug.status === 201, `got ${sug.status}`);
    const bid = sug.body.book.id;
    check("a suggestion counts its suggester as a reader", sug.body.book.readers.length === 1 && sug.body.book.readers[0].isYou);
    check("a lone suggestion expires", sug.body.book.expiresAt > Date.now());
    check("the group shows who suggested", sug.body.book.suggestedBy === "Sam");

    const dupe = await call(base, "POST", `/clubs/${gid}/books`, { token: ana, body: { sourceRef: "lnreader:harbor-lights" } });
    check("the same book twice is refused", dupe.status === 409);

    const joinBook = await call(base, "POST", `/books/${bid}/readers`, { token: ana });
    check("joining a book adds a reader", joinBook.body.book.readers.length === 2);
    check("a second reader stops the clock", joinBook.body.book.expiresAt === null);

    const prog = await call(base, "PUT", `/books/${bid}/progress`, { token: ana, body: { progress: 0.42 } });
    check("progress is kept", prog.status === 200 && prog.body.progress === 0.42);
    const hostProg = await call(base, "PUT", `/books/${bid}/progress`, { token: host, body: { progress: 0.5 } });
    check("progress needs you to be reading", hostProg.status === 409);

    const rated = await call(base, "PUT", `/books/${bid}/rating`, { token: ana, body: { rating: 4.4 } });
    check("a rating is kept, in half stars", rated.status === 200 && rated.body.rating === 4.5, JSON.stringify(rated.body));
    const seen = await call(base, "GET", `/clubs/${gid}`, { token: sam });
    const anaRow = seen.body.books.find((b) => b.id === bid)?.readers.find((r) => r.displayName === "Ana");
    check("the group sees a reader's stars", anaRow?.rating === 4.5, JSON.stringify(anaRow));
    const badRating = await call(base, "PUT", `/books/${bid}/rating`, { token: ana, body: { rating: 7 } });
    check("a rating past five is refused", badRating.status === 400);
    const hostRating = await call(base, "PUT", `/books/${bid}/rating`, { token: host, body: { rating: 3 } });
    check("rating needs you to be reading", hostRating.status === 409);
    const cleared = await call(base, "PUT", `/books/${bid}/rating`, { token: ana, body: { rating: null } });
    check("a rating can be taken back", cleared.status === 200 && cleared.body.rating === null);

    await call(base, "POST", `/clubs/${gid}/books`, { token: ana, body: { sourceRef: "lnreader:iron-garden" } });
    const third = await call(base, "POST", `/clubs/${gid}/books`, { token: ana, body: { sourceRef: "lnreader:dracula" } });
    check("books at once is a limit", third.status === 409, `got ${third.status}`);

    const anon = await call(base, "PATCH", `/clubs/${gid}`, { token: host, body: { showSuggester: false, booksAtOnce: 3, name: "Lantern Nights" } });
    check("the host can change the group", anon.status === 200 && anon.body.club.name === "Lantern Nights" && anon.body.club.booksAtOnce === 3);
    const anonView = await call(base, "GET", `/clubs/${gid}`, { token: host });
    check("suggestions can be anonymous", anonView.body.books.every((b) => b.suggestedBy === null));
    const notHost = await call(base, "PATCH", `/clubs/${gid}`, { token: sam, body: { name: "Mine now" } });
    check("only the host changes the group", notHost.status === 403);

    const fin = await call(base, "PATCH", `/books/${bid}`, { token: host, body: { status: "finished" } });
    check("the host can finish a book", fin.status === 200 && fin.body.book.status === "finished");
    const afterFin = await call(base, "GET", `/clubs/${gid}`, { token: sam });
    check("a finished book moves to finished", afterFin.body.finished.some((b) => b.id === bid) && !afterFin.body.books.some((b) => b.id === bid));
    const samFin = await call(base, "PATCH", `/books/${bid}`, { token: sam, body: { status: "open" } });
    check("only the host finishes books", samFin.status === 403);

    const thread = await call(base, "POST", `/clubs/${gid}/threads`, {
      token: sam, body: { bookId: bid, body: "The lighthouse!", anchor: { exact: "the lighthouse" } },
    });
    check("a thread can name its book", thread.status === 201);

    // --- comics: threads on a page ------------------------------------
    const onPage = await call(base, "POST", `/clubs/${gid}/threads`, {
      token: sam, body: { bookId: bid, body: "That spread.", anchor: { chapter: 12, page: 7 } },
    });
    check("a thread can sit on a page", onPage.status === 201, `got ${onPage.status} ${JSON.stringify(onPage.body)}`);
    check(
      "the page comes back as written",
      onPage.body.thread?.anchor?.page === 7 && onPage.body.thread?.anchor?.chapter === 12,
      JSON.stringify(onPage.body.thread?.anchor)
    );
    const loose = await call(base, "POST", `/clubs/${gid}/threads`, {
      token: sam, body: { bookId: bid, body: "Cover page.", anchor: { page: 0 } },
    });
    check("a single comic needs no chapter", loose.status === 201, `got ${loose.status}`);
    for (const [label, anchor] of [
      ["a negative page", { chapter: 1, page: -1 }],
      ["a fractional page", { chapter: 1, page: 2.5 }],
      ["a page that is text", { chapter: 1, page: "7" }],
      ["a chapter that is text", { chapter: "one", page: 1 }],
      ["an empty anchor", {}],
    ]) {
      const bad = await call(base, "POST", `/clubs/${gid}/threads`, {
        token: sam, body: { bookId: bid, body: "x", anchor },
      });
      check(`${label} is refused`, bad.status === 400, `got ${bad.status}`);
    }
    // Back out of the count the next checks expect.
    for (const t of [onPage.body.thread?.id, loose.body.thread?.id]) {
      const first = (await call(base, "GET", `/clubs/${gid}/threads?book=${bid}`, { token: sam }))
        .body.threads.find((x) => x.id === t)?.comments?.[0]?.id;
      if (first) await call(base, "DELETE", `/comments/${first}`, { token: sam });
    }
    const byBook = await call(base, "GET", `/clubs/${gid}/threads?book=${bid}`, { token: sam });
    check("threads can be read per book", byBook.body.threads.length === 1);
    const counted = await call(base, "GET", `/clubs/${gid}`, { token: sam });
    check("a book counts its comments", counted.body.finished.find((b) => b.id === bid).comments === 1);

    // --- unread comments -------------------------------------------
    const anaView = await call(base, "GET", `/clubs/${gid}`, { token: ana });
    const anaBook = anaView.body.finished.find((b) => b.id === bid);
    check("someone else's comment is unread", anaBook.unread === 1, JSON.stringify(anaBook.unread));
    check("the group adds up what is unread", anaView.body.unread === 1, JSON.stringify(anaView.body.unread));
    check("your own comment is never unread", counted.body.finished.find((b) => b.id === bid).unread === 0);
    const hostView = await call(base, "GET", `/clubs/${gid}`, { token: host });
    check("a book you are not reading has nothing unread", hostView.body.finished.find((b) => b.id === bid).unread === 0);
    const anaThreads = await call(base, "GET", `/clubs/${gid}/threads?book=${bid}`, { token: ana });
    const firstComment = anaThreads.body.threads[0].comments[0];
    check("a comment says it is new", firstComment.new === true, JSON.stringify(firstComment));
    check("your own comment is not new to you", byBook.body.threads[0].comments[0].new === false);
    const hostSeen = await call(base, "PUT", `/books/${bid}/seen`, { token: host, body: { upTo: Date.now() } });
    check("marking read needs you to be reading", hostSeen.status === 409, `got ${hostSeen.status}`);
    const marked = await call(base, "PUT", `/books/${bid}/seen`, { token: ana, body: { upTo: firstComment.createdAt } });
    check("marking read clears it", marked.status === 200 && marked.body.unread === 0, JSON.stringify(marked.body));
    const afterMark = await call(base, "GET", `/clubs/${gid}/threads?book=${bid}`, { token: ana });
    check("a read comment is no longer new", afterMark.body.threads[0].comments[0].new === false);
    await call(base, "POST", `/threads/${thread.body.thread.id}/comments`, { token: sam, body: { body: "And the keeper." } });
    const replyUnread = await call(base, "GET", `/clubs/${gid}`, { token: ana });
    check("a reply after reading is unread", replyUnread.body.unread === 1, JSON.stringify(replyUnread.body.unread));
    const backwards = await call(base, "PUT", `/books/${bid}/seen`, { token: ana, body: { upTo: 1 } });
    check("read never goes backwards", backwards.body.unread === 1, JSON.stringify(backwards.body));

    const r1 = await call(base, "PATCH", `/clubs/${gid}/membership`, { token: sam, body: { displayName: "Samwise" } });
    check("a member can rename themselves", r1.status === 200 && r1.body.you.displayName === "Samwise" && r1.body.you.renamesLeft === 2);
    await call(base, "PATCH", `/clubs/${gid}/membership`, { token: sam, body: { displayName: "Sam 2" } });
    await call(base, "PATCH", `/clubs/${gid}/membership`, { token: sam, body: { displayName: "Sam 3" } });
    const r4 = await call(base, "PATCH", `/clubs/${gid}/membership`, { token: sam, body: { displayName: "Sam 4" } });
    check("renames run out", r4.status === 409);

    await call(base, "PATCH", `/clubs/${gid}/membership`, { token: ana, body: { autoJoin: true } });
    const auto = await call(base, "POST", `/clubs/${gid}/books`, { token: host, body: { sourceRef: "lnreader:emma" } });
    check("reading along automatically joins new books", auto.body.book.readers.some((r) => r.displayName === "Ana"));

    const rmBook = await call(base, "DELETE", `/books/${auto.body.book.id}`, { token: host });
    check("the host can remove a book", rmBook.status === 200);

    // --- words nobody can post ------------------------------------------
    const refused = createFilter("zorbix, snape dies");
    const slur = "xvxr".replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 84) % 26) + 97));
    const caught = ["zorbix", "Zorbix!", "so many ZORBIXES? zorbixs", "z0rb1x", "zórbix", "z.o.r.b.i.x", "z o r b i x",
      "zorbiiiiix", "Snape  DIES", "zor\u200bbix", `you ${slur}`, `${slur.toUpperCase()}s`];
    const let_ = ["A chink in the armour", "Scunthorpe", "a Maine coon", "go-ok then", "Snape lives", "a k y", "", "100% 5 stars!!!",
      "damn, that cliffhanger", "彼は死んだ", "zorbixian"];
    check("a blocked word is caught however it is dressed up", caught.every(refused), caught.filter((t) => !refused(t)).length + " missed");
    check("ordinary words are let through", !let_.some(refused), let_.filter(refused).join(" | "));
    {
      const anchor = { exact: "He said zorbix and left." };
      const host = await call(base, "POST", "/clubs", { auth: basic, body: { name: "Words", sourceRef: "t:/words" } });
      const token = host.body.token, club = host.body.club.id;
      const bad = await call(base, "POST", `/clubs/${club}/threads`, { token, body: { anchor, body: "what a zorbix" } });
      check("a comment with one is refused", bad.status === 400 && /doesn’t allow/.test(bad.body.error), JSON.stringify(bad.body));
      const ok = await call(base, "POST", `/clubs/${club}/threads`, { token, body: { anchor, body: "what a line" } });
      check("the book's own words are not checked", ok.status === 201, `got ${ok.status}`);
      const reply = await call(base, "POST", `/threads/${ok.body.thread.id}/comments`, { token, body: { body: "zorbix" } });
      check("so is a reply", reply.status === 400, `got ${reply.status}`);
      const edited = await call(base, "PATCH", `/comments/${ok.body.thread.comments[0].id}`, { token, body: { body: "zorbix" } });
      check("and an edit", edited.status === 400, `got ${edited.status}`);
      const groupName = await call(base, "POST", "/clubs", { auth: basic, body: { name: "The Zorbix Club" } });
      check("and a group's name", groupName.status === 400, `got ${groupName.status}`);
      const renamedGroup = await call(base, "PATCH", `/clubs/${club}`, { token, body: { name: "Zorbix" } });
      check("and a new name for it", renamedGroup.status === 400, `got ${renamedGroup.status}`);
      const hostName = await call(base, "PATCH", `/clubs/${club}/membership`, { token, body: { displayName: "Zorbix" } });
      check("and a member's", hostName.status === 400, `got ${hostName.status}`);
      const invite = await call(base, "POST", `/clubs/${club}/invites`, { token, body: { uses: 1 } });
      const joiner = await call(base, "POST", "/join", { body: { code: invite.body.code, displayName: "Zorbix" } });
      check("and someone joining", joiner.status === 400, `got ${joiner.status}`);
      const retry = await call(base, "POST", "/join", { body: { code: invite.body.code, displayName: "Robin" } });
      check("who keeps the invite and can try again", retry.status === 201, `got ${retry.status}`);
      const state = await call(base, "GET", `/clubs/${club}`, { token });
      const book = state.body.books[0].id;
      const review = await call(base, "PUT", `/books/${book}/review`, { token, body: { rating: 4, text: "zorbix" } });
      check("and a review", review.status === 400, `got ${review.status}`);
      const quietReview = await call(base, "PUT", `/books/${book}/review`, { token, body: { rating: 4, text: "zorbix", shareWords: false } });
      check("unless its words are kept to yourself", quietReview.status === 200, `got ${quietReview.status}`);
    }

    // --- Washi: colours, codes, replies, likes, media, GIFs, reviews ----
    {
      const colored = await call(base, "POST", "/clubs", {
        auth: basic, body: { name: "Colour Club", displayName: "Maya", color: 4, memberColor: 3 },
      });
      const cHost = colored.body.token;
      const cid = colored.body.club.id;
      const cView = await call(base, "GET", `/clubs/${cid}`, { token: cHost });
      check("the host starts with the colour they picked", cView.body.you.color === 3, JSON.stringify(cView.body.you));
      check("the group keeps its own colour", cView.body.club.color === 4);
      check("the group says what this server can do", cView.body.features?.replies === true && cView.body.features?.media === true
        && cView.body.features?.gifs === true && cView.body.features?.maxVideoSeconds === 60, JSON.stringify(cView.body.features));

      const first = await call(base, "POST", `/clubs/${cid}/invites`, { token: cHost, body: { uses: 50 } });
      const replaced = await call(base, "POST", `/clubs/${cid}/invites`, { token: cHost, body: { uses: 50, replace: true } });
      const stale = await call(base, "POST", "/join", { body: { code: first.body.code, displayName: "Late" } });
      check("a new code takes the old one back", stale.status === 404, `got ${stale.status}`);
      const typed = replaced.body.code.toLowerCase().replace(/^(...)/, "$1 ");
      const priya = await call(base, "POST", "/join", { body: { code: typed, displayName: "Priya", color: 11 } });
      check("a code is found however it is typed", priya.status === 201, `got ${priya.status}`);
      const pTok = priya.body.token;
      const pView = await call(base, "GET", `/clubs/${cid}`, { token: pTok });
      check("a member joins as the colour they picked", pView.body.you.color === 11);
      check("everyone sees each other's colours", pView.body.members.map((m) => m.color).join(",") === "3,11", JSON.stringify(pView.body.members));
      const recolor = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { color: 7 } });
      check("a member can change their colour", recolor.status === 200 && recolor.body.you.color === 7);
      const badColor = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { color: 16 } });
      check("there are sixteen colours", badColor.status === 400, `got ${badColor.status}`);
      const noColor = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { color: null } });
      check("a colour can be unpicked", noColor.body.you.color === null);
      await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { color: 7 } });

      const book = await call(base, "POST", `/clubs/${cid}/books`, { token: cHost, body: { sourceRef: "calibre:pride", title: "Pride and Prejudice" } });
      const pid = book.body.book.id;
      await call(base, "POST", `/books/${pid}/readers`, { token: pTok });

      // replies and likes
      const root = await call(base, "POST", `/clubs/${cid}/threads`, {
        token: cHost, body: { bookId: pid, body: "Mr. Collins!", anchor: { exact: "It is a truth universally acknowledged" } },
      });
      const tid = root.body.thread.id;
      const rootID = root.body.thread.comments[0].id;
      check("a comment carries its author's colour", root.body.thread.comments[0].color === 3);
      check("a comment says who wrote it, within the group", typeof root.body.thread.comments[0].authorId === "string");
      const reply = await call(base, "POST", `/threads/${tid}/comments`, { token: pTok, body: { body: "Worse every chapter.", replyTo: rootID } });
      const replyRow = reply.body.thread.comments[1];
      check("a reply names the comment it answers", reply.status === 201 && replyRow.replyTo === rootID, JSON.stringify(replyRow));
      const other = await call(base, "POST", `/clubs/${cid}/threads`, {
        token: cHost, body: { bookId: pid, body: "Elsewhere", anchor: { exact: "another passage" } },
      });
      const across = await call(base, "POST", `/threads/${tid}/comments`, {
        token: pTok, body: { body: "x", replyTo: other.body.thread.comments[0].id },
      });
      check("a reply cannot reach into another thread", across.status === 404, `got ${across.status}`);

      const like = await call(base, "PUT", `/comments/${rootID}/like`, { token: pTok });
      check("a comment can be liked", like.status === 200 && like.body.likes === 1 && like.body.liked === true, JSON.stringify(like.body));
      await call(base, "PUT", `/comments/${rootID}/like`, { token: pTok });
      const seenLikes = await call(base, "GET", `/clubs/${cid}/threads?book=${pid}`, { token: cHost });
      const rootSeen = seenLikes.body.threads.find((t) => t.id === tid).comments[0];
      check("a like counts once", rootSeen.likes === 1);
      check("you can tell which likes are yours", rootSeen.liked === false);
      const unlike = await call(base, "DELETE", `/comments/${rootID}/like`, { token: pTok });
      check("a like can be taken back", unlike.body.likes === 0 && unlike.body.liked === false);
      const outsider = await call(base, "PUT", `/comments/${rootID}/like`, { token: sam });
      check("nobody outside the group can like", outsider.status === 404, `got ${outsider.status}`);

      // photos and videos
      const notMedia = await upload(base, `/clubs/${cid}/media`, pTok, Buffer.from("just some text, long enough"));
      check("a file that is not a photo or video is refused", notMedia.status === 415, `got ${notMedia.status}`);
      const tooBig = await upload(base, `/clubs/${cid}/media`, pTok, Buffer.concat([JPEG, Buffer.alloc(1100 * 1024)]));
      check("an upload over the limit is refused", tooBig.status === 413, `got ${tooBig.status}`);
      const tooBigSlowly = await sendSlowly(base, "POST", `/clubs/${cid}/media`, `Bearer ${pTok}`,
        Buffer.concat([JPEG, Buffer.alloc(1700 * 1024)]));
      check("and says so to a phone still sending it", tooBigSlowly.first === 413 && tooBigSlowly.next === 200, JSON.stringify(tooBigSlowly));
      const longVideo = await upload(base, `/clubs/${cid}/media?duration=75`, pTok, MP4);
      check("a video over a minute is refused", longVideo.status === 413, `got ${longVideo.status}`);
      const photo = await upload(base, `/clubs/${cid}/media?width=1200&height=900`, pTok, JPEG, "image/png");
      check("a photo uploads", photo.status === 201 && photo.body.media?.kind === "photo", JSON.stringify(photo.body));
      check("what it is comes from its bytes", photo.body.media?.type === "image/jpeg");
      const video = await upload(base, `/clubs/${cid}/media?duration=12.5`, pTok, MP4);
      check("a short video uploads", video.status === 201 && video.body.media?.kind === "video" && video.body.media?.duration === 12.5);
      const strangerUpload = await upload(base, `/clubs/${cid}/media`, sam, JPEG);
      check("only the group can upload to it", strangerUpload.status === 401, `got ${strangerUpload.status}`);

      const pictured = await call(base, "POST", `/threads/${tid}/comments`, {
        token: pTok, body: { attachments: [{ kind: "photo", id: photo.body.media.id }, { kind: "video", id: video.body.media.id }] },
      });
      const pictureRow = pictured.body.thread?.comments?.at(-1);
      check("a comment can be only a photo and a video", pictured.status === 201 && pictureRow?.attachments?.length === 2, JSON.stringify(pictureRow));
      check("an attachment says how big it is", pictureRow?.attachments?.[0]?.width === 1200 && pictureRow?.attachments?.[0]?.url === `media/${photo.body.media.id}`);
      const reused = await call(base, "POST", `/threads/${tid}/comments`, {
        token: pTok, body: { body: "again", attachments: [{ kind: "photo", id: photo.body.media.id }] },
      });
      check("one upload goes on one comment", reused.status === 400, `got ${reused.status}`);
      const hostUpload = await upload(base, `/clubs/${cid}/media`, cHost, JPEG);
      const borrowed = await call(base, "POST", `/threads/${tid}/comments`, {
        token: pTok, body: { attachments: [{ kind: "photo", id: hostUpload.body.media.id }] },
      });
      check("nobody can post someone else's upload", borrowed.status === 400, `got ${borrowed.status}`);
      // --- faces: a photo per member per group, and the group's own ---
      const face = await upload(base, `/clubs/${cid}/media`, pTok, JPEG);
      const faceID = face.body.media.id;
      const faced = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { photo: faceID } });
      check("a member can set a photo", faced.status === 200 && faced.body.you?.photo === faceID, JSON.stringify(faced.body.you));
      check("the server says it keeps photos", faced.body.features?.photos === true);
      const seenFace = await call(base, "GET", `/clubs/${cid}`, { token: cHost });
      check("the group sees it", seenFace.body.members.some((m) => m.photo === faceID) && seenFace.body.club.photo === null);
      const faceComment = await call(base, "POST", `/threads/${tid}/comments`, { token: pTok, body: { body: "with my face" } });
      check("it is beside their comments", faceComment.body.thread?.comments?.at(-1)?.photo === faceID);
      const faceReused = await call(base, "POST", `/threads/${tid}/comments`, {
        token: pTok, body: { attachments: [{ kind: "photo", id: faceID }] },
      });
      check("a face is not an attachment", faceReused.status === 400, `got ${faceReused.status}`);
      const stolenFace = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { photo: hostUpload.body.media.id } });
      check("nobody can wear someone else's upload", stolenFace.status === 400, `got ${stolenFace.status}`);
      const videoFace = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { photo: video.body.media.id } });
      check("a face is a photo", videoFace.status === 400, `got ${videoFace.status}`);
      const face2 = await upload(base, `/clubs/${cid}/media`, pTok, JPEG);
      await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { photo: face2.body.media.id } });
      const oldFace = await call(base, "GET", `/media/${faceID}`, { token: cHost });
      check("changing it deletes the last one", oldFace.status === 404, `got ${oldFace.status}`);
      const unfaced = await call(base, "PATCH", `/clubs/${cid}/membership`, { token: pTok, body: { photo: null } });
      const noFace = await call(base, "GET", `/media/${face2.body.media.id}`, { token: cHost });
      check("a photo can be taken off", unfaced.body.you?.photo === null && noFace.status === 404);
      const memberBanner = await call(base, "PATCH", `/clubs/${cid}`, { token: pTok, body: { photo: null } });
      check("only the host sets the group's photo", memberBanner.status === 403, `got ${memberBanner.status}`);
      const banner = await upload(base, `/clubs/${cid}/media`, cHost, JPEG);
      const bannered = await call(base, "PATCH", `/clubs/${cid}`, { token: cHost, body: { photo: banner.body.media.id } });
      check("the host can", bannered.status === 200 && bannered.body.club?.photo === banner.body.media.id);

      const empty = await call(base, "POST", `/threads/${tid}/comments`, { token: pTok, body: { attachments: [] } });
      check("a comment still needs something in it", empty.status === 400);

      const fetched = await fetch(`${base}/media/${photo.body.media.id}`, { headers: { authorization: `Bearer ${cHost}` } });
      const fetchedBytes = Buffer.from(await fetched.arrayBuffer());
      check("a member can fetch a photo", fetched.status === 200 && fetchedBytes.equals(JPEG), `got ${fetched.status}`);
      check("it is served as what it is", fetched.headers.get("content-type") === "image/jpeg" && fetched.headers.get("x-content-type-options") === "nosniff");
      const part = await fetch(`${base}/media/${video.body.media.id}`, { headers: { authorization: `Bearer ${cHost}`, range: "bytes=0-9" } });
      check("a video can be fetched in parts", part.status === 206 && (await part.arrayBuffer()).byteLength === 10, `got ${part.status}`);
      const peek = await fetch(`${base}/media/${photo.body.media.id}`, { headers: { authorization: `Bearer ${sam}` } });
      check("nobody outside the group sees its photos", peek.status === 404, `got ${peek.status}`);
      const anonPeek = await fetch(`${base}/media/${photo.body.media.id}`);
      check("a photo needs a member's token", anonPeek.status === 401, `got ${anonPeek.status}`);

      const doomed = await call(base, "POST", `/threads/${tid}/comments`, { token: cHost, body: { body: "to be deleted", replyTo: replyRow.id } });
      const doomedID = doomed.body.thread.comments.at(-1).id;
      const under = await call(base, "POST", `/threads/${tid}/comments`, { token: pTok, body: { body: "under it", replyTo: doomedID } });
      const underID = under.body.thread.comments.at(-1).id;
      await call(base, "DELETE", `/comments/${doomedID}`, { token: cHost });
      const moved = (await call(base, "GET", `/clubs/${cid}/threads?book=${pid}`, { token: pTok })).body.threads
        .find((t) => t.id === tid).comments.find((c) => c.id === underID);
      check("deleting a comment moves its replies up a level", moved?.replyTo === replyRow.id, JSON.stringify(moved));

      await call(base, "DELETE", `/comments/${pictureRow.id}`, { token: pTok });
      const afterDelete = await fetch(`${base}/media/${photo.body.media.id}`, { headers: { authorization: `Bearer ${cHost}` } });
      check("deleting a comment deletes its photos", afterDelete.status === 404, `got ${afterDelete.status}`);

      // GIFs
      const search = await call(base, "GET", `/clubs/${cid}/gifs?q=wave`, { token: pTok });
      check("GIFs can be searched through the server", search.status === 200 && search.body.gifs?.length === 1 && search.body.gifs[0].id === "abc123XYZ", JSON.stringify(search.body));
      check("the phone never sees the key or Giphy's addresses",
        !JSON.stringify(search.body).includes("test-giphy-key") && !JSON.stringify(search.body).includes("giphy.com"));
      check("the server asked Giphy with its key", giphy.asked.some((a) => a.startsWith("/v1/gifs/search") && a.includes("q=wave")));
      const trending = await call(base, "GET", `/clubs/${cid}/gifs`, { token: pTok });
      check("no words shows what is trending", trending.status === 200 && giphy.asked.some((a) => a.startsWith("/v1/gifs/trending")));
      const gifSearchOutside = await call(base, "GET", `/clubs/${cid}/gifs?q=x`, { token: sam });
      check("searching GIFs needs the group's token", gifSearchOutside.status === 401, `got ${gifSearchOutside.status}`);
      const gif = await fetch(`${base}/gifs/abc123XYZ`, { headers: { authorization: `Bearer ${pTok}` } });
      check("a GIF comes through the server", gif.status === 200 && gif.headers.get("content-type") === "image/gif", `got ${gif.status}`);
      const badGif = await fetch(`${base}/gifs/..%2Fetc`, { headers: { authorization: `Bearer ${pTok}` } });
      check("only Giphy ids are fetched", badGif.status === 404, `got ${badGif.status}`);
      const gifComment = await call(base, "POST", `/threads/${tid}/comments`, {
        token: pTok, body: { attachments: [{ kind: "gif", id: "abc123XYZ", width: 200, height: 150 }] },
      });
      const gifRow = gifComment.body.thread?.comments?.at(-1);
      check("a comment can be a GIF", gifComment.status === 201 && gifRow?.attachments?.[0]?.url === "gifs/abc123XYZ", JSON.stringify(gifRow));

      // reviews
      const hostReviewed = await call(base, "PUT", `/books/${pid}/review`, { token: cHost, body: { rating: 5 } });
      check("a review needs a rating", (await call(base, "PUT", `/books/${pid}/review`, { token: cHost, body: { text: "words" } })).status === 400);
      check("the host can review their own suggestion", hostReviewed.status === 200);
      const hostReview = hostReviewed.body.book.readers.find((r) => r.isYou);
      check("a review is kept with its rating", hostReview?.reviewed === true && hostReview?.rating === 5);
      check("one review is not everyone", hostReviewed.body.book.status === "open" && hostReviewed.body.book.reviewed === 1);
      const quiet = await call(base, "PUT", `/books/${pid}/review`, {
        token: pTok, body: { rating: 4, text: "Slow first half.", shareWords: false },
      });
      check("when everyone has reviewed, the group has finished together", quiet.body.book.status === "finished", JSON.stringify(quiet.body.book?.status));
      const hostSees = await call(base, "GET", `/clubs/${cid}`, { token: cHost });
      const pRow = hostSees.body.finished.find((b) => b.id === pid)?.readers.find((r) => r.displayName === "Priya");
      check("words kept from the group stay kept", pRow?.review === null && pRow?.rating === 4 && pRow?.reviewed === true, JSON.stringify(pRow));
      const pSees = quiet.body.book.readers.find((r) => r.isYou);
      check("you always see your own words", pSees?.review === "Slow first half." && pSees?.sharesWords === false);
      const unreview = await call(base, "DELETE", `/books/${pid}/review`, { token: pTok });
      check("a review can be taken back", unreview.status === 200 && unreview.body.book.readers.find((r) => r.isYou).reviewed === false);
      const outsiderReview = await call(base, "PUT", `/books/${pid}/review`, { token: sam, body: { rating: 3 } });
      check("only the group reviews its books", outsiderReview.status === 404, `got ${outsiderReview.status}`);

      // reports
      const selfReport = await call(base, "POST", `/clubs/${cid}/reports`, { token: pTok, body: { memberId: pView.body.you.id } });
      check("nobody reports themselves", selfReport.status === 400, `got ${selfReport.status}`);
      const hostID = pView.body.members.find((m) => m.role === "owner").id;
      const report = await call(base, "POST", `/clubs/${cid}/reports`, {
        token: pTok, body: { memberId: hostID, commentId: rootID, note: "Spoilers in chapter one" },
      });
      check("a member can tell the host", report.status === 201, `got ${report.status}`);
      const wrongComment = await call(base, "POST", `/clubs/${cid}/reports`, {
        token: pTok, body: { memberId: hostID, commentId: replyRow.id },
      });
      check("a reported comment has to be theirs", wrongComment.status === 404, `got ${wrongComment.status}`);
      const memberList = await call(base, "GET", `/clubs/${cid}/reports`, { token: pTok });
      check("only the host reads reports", memberList.status === 403, `got ${memberList.status}`);
      const hostList = await call(base, "GET", `/clubs/${cid}/reports`, { token: cHost });
      const r0 = hostList.body.reports?.[0];
      check("the host sees what was reported", r0?.note === "Spoilers in chapter one" && r0?.comment?.body === "Mr. Collins!" && r0?.member?.displayName === "Maya", JSON.stringify(r0));
      check("the host is told there are reports", (await call(base, "GET", `/clubs/${cid}`, { token: cHost })).body.reports === 1);
      check("members are not", (await call(base, "GET", `/clubs/${cid}`, { token: pTok })).body.reports === 0);
      const dismissed = await call(base, "DELETE", `/reports/${r0.id}`, { token: cHost });
      check("the host can dismiss a report", dismissed.status === 200 && (await call(base, "GET", `/clubs/${cid}`, { token: cHost })).body.reports === 0);

      // the group's media folder goes with the group
      await upload(base, `/clubs/${cid}/media`, pTok, JPEG);
      const hadFolder = (await readdir(join(dir, "media")).catch(() => [])).includes(cid);
      await call(base, "DELETE", `/clubs/${cid}`, { token: cHost });
      const stillFolder = (await readdir(join(dir, "media")).catch(() => [])).includes(cid);
      check("disbanding a group deletes its photos", hadFolder && !stillFolder);
    }

    const samDisband = await call(base, "DELETE", `/clubs/${gid}`, { token: sam });
    check("only the host disbands", samDisband.status === 403);
    const disband = await call(base, "DELETE", `/clubs/${gid}`, { token: host });
    check("the host can disband", disband.status === 200);
    const gone = await call(base, "GET", `/clubs/${gid}`, { token: sam });
    check("a disbanded group lets nobody in", gone.status === 401);
    }

    // --- activity ----------------------------------------------------
    {
      const a = await call(base, "POST", "/clubs", { auth: basic, body: { name: "Activity", displayName: "Host" } });
      const aid = a.body.club.id;
      const aHost = a.body.token;
      const aInv = await call(base, "POST", `/clubs/${aid}/invites`, { token: aHost, body: { uses: 3 } });
      const mia = (await call(base, "POST", "/join", { body: { code: aInv.body.code, displayName: "Mia" } })).body.token;
      const book = await call(base, "POST", `/clubs/${aid}/books`, {
        token: aHost, body: { sourceRef: "lnreader:activity-book", title: "Activity Book" },
      });
      const abid = book.body.book.id;
      await call(base, "POST", `/books/${abid}/readers`, { token: mia });
      await call(base, "PUT", `/books/${abid}/progress`, { token: mia, body: { progress: 0.3 } });
      const said = await call(base, "POST", `/clubs/${aid}/threads`, {
        token: aHost, body: { bookId: abid, body: "Look at this", anchor: { exact: "a passage", progression: 0.2 } },
      });
      const atid = said.body.thread.id;
      await call(base, "POST", `/threads/${atid}/comments`, {
        token: mia, body: { body: "I see it", replyTo: said.body.thread.comments[0].id },
      });
      await call(base, "POST", `/clubs/${aid}/threads`, {
        token: aHost, body: { bookId: abid, body: "The ending!", anchor: { exact: "far on", progression: 0.9 } },
      });
      await call(base, "POST", `/clubs/${aid}/threads`, {
        token: aHost, body: { bookId: abid, body: "Look  at\nthis too", anchor: { page: 3, progression: 0.1 } },
      });
      await call(base, "POST", "/join", { body: { code: aInv.body.code, displayName: "Late" } });

      const kinds = (events) => events.map((e) => e.kind).sort().join(",");
      const hostFeed = await call(base, "GET", `/clubs/${aid}/activity`, { token: aHost });
      check("activity tells you who answered you", hostFeed.status === 200 && kinds(hostFeed.body.events) === "joined,joined,reply",
        JSON.stringify(hostFeed.body));
      const answer = hostFeed.body.events.find((e) => e.kind === "reply");
      check("a reply in activity says where it is", answer?.member.displayName === "Mia" && answer.text === "I see it" &&
        answer.bookTitle === "Activity Book" && answer.threadId === atid && answer.anchor.exact === "a passage", JSON.stringify(answer));

      const miaFeed = await call(base, "GET", `/clubs/${aid}/activity`, { token: mia });
      check("activity has comments in your book, proposals and joins, never your own",
        kinds(miaFeed.body.events) === "comment,comment,joined,proposed", JSON.stringify(miaFeed.body));
      check("activity leaves out comments past where you are",
        !miaFeed.body.events.some((e) => e.text === "The ending!"));
      check("activity flattens a comment to one line",
        miaFeed.body.events.some((e) => e.text === "Look at this too"));
      check("activity is newest first",
        miaFeed.body.events.every((e, i, all) => i === 0 || all[i - 1].at >= e.at));
      const proposal = miaFeed.body.events.find((e) => e.kind === "proposed");
      check("a proposal names who suggested it", proposal?.member?.displayName === "Host" && proposal.bookId === abid);

      await call(base, "PUT", `/books/${abid}/progress`, { token: mia, body: { progress: 0.95 } });
      const caughtUp = await call(base, "GET", `/clubs/${aid}/activity`, { token: mia });
      check("reading past a comment brings it in", caughtUp.body.events.some((e) => e.text === "The ending!"));
      const newest = Math.max(...caughtUp.body.events.map((e) => e.at));
      const since = await call(base, "GET", `/clubs/${aid}/activity?since=${newest}`, { token: mia });
      check("activity since a moment has only what came after", since.status === 200 && since.body.events.length === 0,
        JSON.stringify(since.body));

      await call(base, "PATCH", `/clubs/${aid}`, { token: aHost, body: { showSuggester: false } });
      const anonFeed = await call(base, "GET", `/clubs/${aid}/activity`, { token: mia });
      check("an anonymous proposal stays anonymous in activity",
        anonFeed.body.events.find((e) => e.kind === "proposed")?.member === null);

      const elsewhere = await call(base, "POST", "/clubs", { auth: basic, body: { name: "Elsewhere", displayName: "Other" } });
      const outsider = await call(base, "GET", `/clubs/${aid}/activity`, { token: elsewhere.body.token });
      check("activity is only for the group's members", outsider.status === 401, `got ${outsider.status}`);
      const aState = await call(base, "GET", `/clubs/${aid}`, { token: mia });
      check("the group says it keeps activity", aState.body.features?.activity === true);

      // A manga: progress is the whole series, a page's place is its chapter's.
      const manga = await call(base, "POST", `/clubs/${aid}/books`, {
        token: aHost, body: { sourceRef: "suwayomi:1:2", title: "Activity Manga" },
      });
      const mbid = manga.body.book.id;
      await call(base, "POST", `/books/${mbid}/readers`, { token: mia });
      await call(base, "PUT", `/books/${mbid}/progress`, { token: mia, body: { progress: 0.5, chapter: 5, chapterProgress: 0.2 } });
      const onPage = async (chapter, progression, body) => call(base, "POST", `/clubs/${aid}/threads`, {
        token: aHost, body: { bookId: mbid, body, anchor: { page: 1, chapter, progression } },
      });
      await onPage(9, 0, "Chapter nine opens big");
      await onPage(4, 1, "End of chapter four");
      await onPage(5, 0.1, "Early in five");
      await onPage(5, 0.8, "Late in five");
      const texts = async () => (await call(base, "GET", `/clubs/${aid}/activity`, { token: mia })).body.events.map((e) => e.text);
      const inManga = await texts();
      check("a manga comment in a later chapter is a spoiler, however early on its page",
        !inManga.includes("Chapter nine opens big"), JSON.stringify(inManga));
      check("a manga comment at the end of a chapter you finished is not",
        inManga.includes("End of chapter four"), JSON.stringify(inManga));
      check("in your chapter, a page is measured against how far into it you are",
        inManga.includes("Early in five") && !inManga.includes("Late in five"), JSON.stringify(inManga));
      await call(base, "PUT", `/books/${mbid}/progress`, { token: mia, body: { progress: 0.5 } });
      const noChapter = await texts();
      check("without your chapter, a manga's comments stay out",
        !noChapter.some((t) => ["End of chapter four", "Early in five", "Chapter nine opens big"].includes(t)), JSON.stringify(noChapter));
      await call(base, "PUT", `/books/${mbid}/progress`, { token: mia, body: { progress: 1 } });
      check("a finished series lets every comment in", (await texts()).includes("Chapter nine opens big"));
    }

    // --- rate limiting ---------------------------------------------
    let limited = false;
    for (let i = 0; i < 15; i++) {
      const r = await call(base, "POST", "/join", {
        body: { code: "ZZZZ-ZZZZ-ZZZZ", displayName: "Guesser" },
      });
      if (r.status === 429) {
        limited = true;
        break;
      }
    }
    check("guessing invites gets rate limited", limited);

    // --- accounts ---------------------------------------------------
    const meAdmin = await call(base, "GET", "/accounts/me", { auth: basic });
    check("the admin is signed in as admin",
      meAdmin.status === 200 && meAdmin.body.role === "admin" && meAdmin.body.name === ADMIN.user,
      JSON.stringify(meAdmin.body));

    const anon = await call(base, "GET", "/accounts", {});
    check("listing accounts needs a login", anon.status === 401, `got ${anon.status}`);

    const account = await call(base, "POST", "/accounts", { auth: basic, body: { name: "Brother" } });
    check("the admin can make an account", account.status === 201, `got ${account.status}`);
    check("its name is lowercased", account.body.account?.name === "brother", JSON.stringify(account.body));
    check("its password comes back once", typeof account.body.password === "string" && account.body.password.length >= 16);
    const brother = basicFor("brother", account.body.password);

    const dupe = await call(base, "POST", "/accounts", { auth: basic, body: { name: "brother" } });
    check("a name can only be taken once", dupe.status === 409, `got ${dupe.status}`);

    const badName = await call(base, "POST", "/accounts", { auth: basic, body: { name: "no spaces please" } });
    check("a bad name is refused", badName.status === 400, `got ${badName.status}`);

    const adminName = await call(base, "POST", "/accounts", { auth: basic, body: { name: ADMIN.user } });
    check("the admin's name cannot be taken", adminName.status === 400, `got ${adminName.status}`);

    const meBrother = await call(base, "GET", "/accounts/me", { auth: brother });
    check("the new account can sign in", meBrother.status === 200 && meBrother.body.role === "user",
      JSON.stringify(meBrother.body));

    const noBackup = await call(base, "GET", "/accounts/me/profile", { auth: brother });
    check("no backup yet is a 404", noBackup.status === 404, `got ${noBackup.status}`);
    const profile = { name: "Bro", ratings: { "ref:lnreader:x": 4 } };
    const saved = await call(base, "PUT", "/accounts/me/profile", { auth: brother, body: { profile } });
    check("a profile can be backed up", saved.status === 200 && saved.body.updatedAt > 0, `got ${saved.status}`);
    const back = await call(base, "GET", "/accounts/me/profile", { auth: brother });
    check("the backup comes back as written", JSON.stringify(back.body.profile) === JSON.stringify(profile), JSON.stringify(back.body));
    const adminBack = await call(base, "GET", "/accounts/me/profile", { auth: basic });
    check("one account cannot read another's backup", adminBack.status === 404, `got ${adminBack.status}`);
    const anonBack = await call(base, "GET", "/accounts/me/profile", {});
    check("a backup needs a login", anonBack.status === 401, `got ${anonBack.status}`);
    const notObject = await call(base, "PUT", "/accounts/me/profile", { auth: brother, body: { profile: [1, 2] } });
    check("a backup must be an object", notObject.status === 400, `got ${notObject.status}`);

    // A long Backlog: four hundred titles of about two and a half
    // kilobytes each, over the old 512 KB limit and well under the new.
    const entry = { id: "urn:x", title: "A title", summary: "b".repeat(2400) };
    const backlog = Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, entry: { ...entry, id: `urn:${i}` } }));
    const big = await call(base, "PUT", "/accounts/me/profile", { auth: brother, body: { profile: { name: "Bro", ratings: {}, backlog } } });
    check("a backup with a long Backlog is taken", big.status === 200, `got ${big.status}`);
    const bigBack = await call(base, "GET", "/accounts/me/profile", { auth: brother });
    check("the long Backlog comes back whole", bigBack.body.profile?.backlog?.length === 400, `got ${bigBack.body.profile?.backlog?.length}`);
    const huge = await sendSlowly(base, "PUT", "/accounts/me/profile", brother,
      Buffer.from(JSON.stringify({ profile: { name: "Bro", ratings: {}, pad: "x".repeat(6 * 1024 * 1024) } })));
    check("a backup over 4 MB is refused, and the phone is told", huge.first === 400, `got ${huge.first}`);
    check("what is sent next on that connection still works", huge.next === 200, `got ${huge.next}`);
    const kept = await call(base, "GET", "/accounts/me/profile", { auth: brother });
    check("a refused backup leaves the last one", kept.body.profile?.backlog?.length === 400, `got ${kept.status}`);
    await call(base, "PUT", "/accounts/me/profile", { auth: brother, body: { profile } });

    // --- where you left off -------------------------------------------
    const PLACES = "/accounts/me/places";
    const put = (auth, writer, ...places) => call(base, "PUT", PLACES, { auth, body: { writer, places } });
    const find = async (auth, book) => (await call(base, "POST", `${PLACES}/find`, { auth, body: { book } })).body.place;
    const cbz = { book: "manga/One/ch 1.cbz", locator: '{"href":"001.jpg"}', page: 3, progress: 0.25, ago: 60_000 };
    check("the app is told this server keeps places", meBrother.body.places === true, JSON.stringify(meBrother.body));
    check("no place yet is null", (await find(brother, cbz.book)) === null);

    const placed = await put(brother, "phone", cbz);
    check("a place is kept", placed.status === 200 && placed.body.newer?.length === 0, JSON.stringify(placed));
    const found = await find(brother, cbz.book);
    check(
      "it comes back as sent, with how long ago it was read",
      found.locator === cbz.locator && found.page === 3 && found.progress === 0.25 && found.writer === "phone"
        && found.ago >= 60_000 && found.ago < 70_000,
      JSON.stringify(found),
    );
    check("one account cannot see another's place", (await find(basic, cbz.book)) === null);
    for (const [method, path] of [["PUT", PLACES], ["DELETE", PLACES], ["POST", `${PLACES}/find`]]) {
      const anon = await call(base, method, path, method === "DELETE" ? {} : { body: { book: cbz.book, writer: "x", places: [] } });
      check(`${method} ${path} needs a login`, anon.status === 401, `got ${anon.status}`);
    }

    const later = await put(brother, "mac", { ...cbz, page: 9, progress: 0.8, ago: 0 });
    check("a place read later replaces it", later.body.newer?.length === 0 && (await find(brother, cbz.book)).page === 9);
    const back1 = await put(brother, "phone", { ...cbz, page: 5, progress: 0.4, ago: 30_000 });
    check(
      "one read earlier does not, however late it arrives, and the phone is told",
      back1.body.newer?.[0] === cbz.book && (await find(brother, cbz.book)).page === 9,
      JSON.stringify(back1.body),
    );
    await put(brother, "phone", { ...cbz, page: 2, progress: 0.1, ago: 0 });
    check("one further back that was read last wins", (await find(brother, cbz.book)).page === 2);
    await put(brother, "phone", { ...cbz, page: 4, progress: 0.3, ago: -99_999_999 });
    check("a phone cannot say it read in the future", (await find(brother, cbz.book)).ago < 10_000);
    await put(brother, "phone", { ...cbz, book: "old", ago: 1e300 });
    check("nor before there was time", (await find(brother, "old"))?.page === 3);

    for (const [what, wrong] of [
      ["no book", { ...cbz, book: "" }],
      ["a very long book id", { ...cbz, book: "x".repeat(1001) }],
      ["a very long place", { ...cbz, locator: "x".repeat(4001) }],
      ["a place that is not text", { ...cbz, locator: { href: "x" } }],
      ["a page that is not a number", { ...cbz, page: "3" }],
      ["more than the whole book", { ...cbz, progress: 1.1 }],
      ["no progress", { ...cbz, progress: undefined }],
      ["no time", { ...cbz, ago: undefined }],
    ]) {
      const refusedPlace = await put(brother, "phone", { ...cbz, book: "good" }, wrong);
      check(`${what} is refused`, refusedPlace.status === 400, `got ${refusedPlace.status}`);
    }
    check("a refused request keeps none of it", (await find(brother, "good")) === null);
    const tooMany = await put(brother, "phone", ...Array.from({ length: 51 }, (_, i) => ({ ...cbz, book: `m${i}` })));
    check("only so many at once", tooMany.status === 400, `got ${tooMany.status}`);

    const longest = Array.from({ length: 50 }, (_, i) => ({ ...cbz, book: String(i).padEnd(1000, "本"), locator: "本".repeat(4000) }));
    const heaviest = await put(brother, "phone", ...longest);
    check("the most and longest a phone may send fit", heaviest.status === 200, `got ${heaviest.status}`);

    await put(basic, "mac", { ...cbz, page: 7 });
    for (let from = 0; from < 5000; from += 50) {
      await put(brother, "phone", ...Array.from({ length: 50 }, (_, i) => ({ ...cbz, book: `m${from + i}` })));
    }
    check("the oldest place makes room for new ones", (await find(brother, cbz.book)) === null);
    check("and the newest are kept", (await find(brother, "m0")) !== null && (await find(brother, "m4999")) !== null);
    check("another account's are left alone", (await find(basic, cbz.book)).page === 7);

    const { file: snapshot } = await backupNow(new DatabaseSync(join(dir, "club.db")), { dir: join(dir, "places-backup"), keep: 1 });
    const saved5000 = new DatabaseSync(snapshot, { readOnly: true }).prepare("SELECT COUNT(*) AS n FROM place").get().n;
    check("backups hold the places", saved5000 === 5001, `got ${saved5000}`);

    const wiped = await call(base, "DELETE", PLACES, { auth: brother });
    check("an account can delete all its places", wiped.status === 200 && (await find(brother, "m0")) === null, `got ${wiped.status}`);
    check("and nobody else's", (await find(basic, cbz.book)) !== null);
    await call(base, "DELETE", PLACES, { auth: basic });

    const brotherLists = await call(base, "GET", "/accounts", { auth: brother });
    check("an account cannot see the others", brotherLists.status === 403, `got ${brotherLists.status}`);

    const brotherMakes = await call(base, "POST", "/accounts", { auth: brother, body: { name: "sneaky" } });
    check("an account cannot make accounts", brotherMakes.status === 403, `got ${brotherMakes.status}`);

    const acct_listed = await call(base, "GET", "/accounts", { auth: basic });
    check("the list has the admin and the account",
      acct_listed.body.accounts?.map((a) => a.name).join(",") === `${ADMIN.user},brother`,
      JSON.stringify(acct_listed.body));
    check("no password or hash is acct_listed", !JSON.stringify(acct_listed.body).match(/pass|scrypt/i));

    const brotherClub = await call(base, "POST", "/clubs", {
      auth: brother,
      body: { name: "Brother's Club", sourceRef: "cotereader:/novel/cote", displayName: "Bro" },
    });
    check("any account can start a group", brotherClub.status === 201, `got ${brotherClub.status}`);

    // --- the login check Caddy asks ---------------------------------
    const authAnon = await fetch(`${authBase}/auth?scope=catalog`);
    check("the login check refuses no credential", authAnon.status === 401, `got ${authAnon.status}`);
    check("and asks the browser to sign in", (authAnon.headers.get("www-authenticate") || "").startsWith("Basic"));

    const authFeed = await fetch(`${authBase}/auth?scope=catalog`, {
      headers: { authorization: brother, "x-forwarded-uri": "/opds/books?page=2" },
    });
    check("an account may read the catalog", authFeed.status === 200, `got ${authFeed.status}`);
    check("and is passed upstream as the admin", authFeed.headers.get("x-shelf-upstream") === basic);

    for (const path of ["/page/x/1?n=3", "/download/a.cbz", "/cover/a", "/thumb/a", "/"]) {
      const r = await fetch(`${authBase}/auth?scope=catalog`, {
        headers: { authorization: brother, "x-forwarded-uri": path },
      });
      check(`an account may fetch ${path}`, r.status === 200, `got ${r.status}`);
    }

    for (const path of ["/admin", "/admin/settings", "/api/books/delete", "/api/upload/x", "/kosync/users/create"]) {
      const r = await fetch(`${authBase}/auth?scope=catalog`, {
        headers: { authorization: brother, "x-forwarded-uri": path },
      });
      check(`an account may not reach ${path}`, r.status === 403, `got ${r.status}`);
    }

    const adminPage = await fetch(`${authBase}/auth?scope=catalog`, {
      headers: { authorization: basic, "x-forwarded-uri": "/admin/settings" },
    });
    check("the admin may reach the catalog's admin pages", adminPage.status === 200, `got ${adminPage.status}`);

    const fetchScope = await fetch(`${authBase}/auth?scope=fetch`, {
      headers: { authorization: brother, "x-forwarded-uri": "/extensions" },
    });
    check("an account may use the fetchers", fetchScope.status === 200, `got ${fetchScope.status}`);

    const authOnMain = await call(base, "GET", "/auth?scope=catalog", { auth: brother });
    check("the login check is not on the public port", authOnMain.status === 404, `got ${authOnMain.status}`);

    // --- resetting and removing --------------------------------------
    const reset = await call(base, "POST", "/accounts/brother/password", { auth: basic });
    check("the admin can reset a password", reset.status === 200 && reset.body.password !== account.body.password);
    const oldPassword = await call(base, "GET", "/accounts/me", { auth: brother });
    check("the old password stops working at once", oldPassword.status === 401, `got ${oldPassword.status}`);
    const fresh = basicFor("brother", reset.body.password);
    const newPassword = await call(base, "GET", "/accounts/me", { auth: fresh });
    check("the new one works", newPassword.status === 200, `got ${newPassword.status}`);

    const cannotRemoveAdmin = await call(base, "DELETE", `/accounts/${ADMIN.user}`, { auth: basic });
    check("the admin account cannot be acct_removed", cannotRemoveAdmin.status === 400, `got ${cannotRemoveAdmin.status}`);

    const acct_removed = await call(base, "DELETE", "/accounts/brother", { auth: basic });
    check("the admin can remove an account", acct_removed.status === 200, `got ${acct_removed.status}`);
    const gone = await fetch(`${authBase}/auth?scope=catalog`, {
      headers: { authorization: fresh, "x-forwarded-uri": "/opds" },
    });
    check("a acct_removed account is refused at once", gone.status === 401, `got ${gone.status}`);

    const stillMember = await call(base, "GET", `/clubs/${brotherClub.body.club?.id}`, { token: brotherClub.body.token });
    check("their group membership is separate and still works", stillMember.status === 200, `got ${stillMember.status}`);

    // --- deleting your own login --------------------------------------
    const leaver = await call(base, "POST", "/accounts", { auth: basic, body: { name: "leaver" } });
    const leaverAuth = basicFor("leaver", leaver.body.password);
    await call(base, "PUT", "/accounts/me/profile", { auth: leaverAuth, body: { profile } });
    await put(leaverAuth, "phone", cbz);
    const anonDelete = await call(base, "DELETE", "/accounts/me");
    check("deleting your login needs the login", anonDelete.status === 401, `got ${anonDelete.status}`);
    const adminSelf = await call(base, "DELETE", "/accounts/me", { auth: basic });
    check("the admin's own login is not deleted here", adminSelf.status === 400, `got ${adminSelf.status}`);
    const selfDeleted = await call(base, "DELETE", "/accounts/me", { auth: leaverAuth });
    check("you can delete your own login", selfDeleted.status === 200, `got ${selfDeleted.status}`);
    const afterLeaving = await call(base, "GET", "/accounts/me", { auth: leaverAuth });
    check("a deleted login is refused at once", afterLeaving.status === 401, `got ${afterLeaving.status}`);
    const again = await call(base, "POST", "/accounts", { auth: basic, body: { name: "leaver" } });
    const inherited = await call(base, "GET", "/accounts/me/profile", { auth: basicFor("leaver", again.body.password) });
    check("the backup went with it", again.status === 201 && inherited.status === 404, `got ${inherited.status}`);
    check("and the reading places", (await find(basicFor("leaver", again.body.password), cbz.book)) === null);
    await call(base, "DELETE", "/accounts/leaver", { auth: basic });
    const reserved = await call(base, "POST", "/accounts", { auth: basic, body: { name: "me" } });
    check("nobody can be called \"me\"", reserved.status === 409, `got ${reserved.status}`);

    // --- asking for a login -------------------------------------------
    const cousinPassword = "cousin-made-this-up-on-her-phone";
    const asked = await call(base, "POST", "/access", { body: { name: "Cousin", password: cousinPassword } });
    check("anyone can ask for a login", asked.status === 202 && /^[0-9a-f]{32}$/.test(asked.body.id ?? ""), `got ${asked.status}`);
    check("the name is lowercased", asked.body.name === "cousin");
    check("the answer does not echo the password", !JSON.stringify(asked.body).includes(cousinPassword));

    const cousin = basicFor("cousin", cousinPassword);
    const notYet = await fetch(`${authBase}/auth?scope=catalog`, { headers: { authorization: cousin, "x-forwarded-uri": "/opds" } });
    check("asking alone does not sign you in", notYet.status === 401, `got ${notYet.status}`);

    const pending = await call(base, "GET", `/access/${asked.body.id}`);
    check("the asker can see it is waiting", pending.status === 200 && pending.body.status === "pending", JSON.stringify(pending.body));
    const unknown = await call(base, "GET", `/access/${"0".repeat(32)}`);
    check("an unknown request is 404", unknown.status === 404, `got ${unknown.status}`);

    const sameName = await call(base, "POST", "/access", { body: { name: "cousin", password: "another-long-password-here" } });
    check("a name already asked for is refused", sameName.status === 409, `got ${sameName.status}`);
    const takenName = await call(base, "POST", "/access", { body: { name: ADMIN.user, password: "another-long-password-here" } });
    check("the admin's name cannot be asked for", takenName.status === 409, `got ${takenName.status}`);
    const shortPassword = await call(base, "POST", "/access", { body: { name: "shorty", password: "short" } });
    check("a short password is refused", shortPassword.status === 400, `got ${shortPassword.status}`);

    const meWaiting = await call(base, "GET", "/accounts/me", { auth: basic });
    check("the admin is told someone is waiting", meWaiting.body.waiting === 1, JSON.stringify(meWaiting.body));

    const anonWaiting = await call(base, "GET", "/accounts/requests");
    check("the waiting list needs a login", anonWaiting.status === 401, `got ${anonWaiting.status}`);
    const waitingList = await call(base, "GET", "/accounts/requests", { auth: basic });
    check(
      "the admin sees who is waiting, without passwords",
      waitingList.body.requests?.length === 1 && waitingList.body.requests[0].name === "cousin"
        && !("pass_hash" in waitingList.body.requests[0]) && !("password" in waitingList.body.requests[0]),
      JSON.stringify(waitingList.body),
    );

    const anonApprove = await call(base, "POST", `/accounts/requests/${asked.body.id}/approve`);
    check("approving needs the admin", anonApprove.status === 401, `got ${anonApprove.status}`);

    const approved = await call(base, "POST", `/accounts/requests/${asked.body.id}/approve`, { auth: basic });
    check("the admin can approve", approved.status === 200 && approved.body.account?.name === "cousin", JSON.stringify(approved.body));
    const nowIn = await fetch(`${authBase}/auth?scope=catalog`, { headers: { authorization: cousin, "x-forwarded-uri": "/opds" } });
    check("once approved, the password they chose signs them in", nowIn.status === 200, `got ${nowIn.status}`);
    const seen = await call(base, "GET", `/access/${asked.body.id}`);
    check("the asker can see it was approved", seen.body.status === "approved", JSON.stringify(seen.body));
    const twice = await call(base, "POST", `/accounts/requests/${asked.body.id}/approve`, { auth: basic });
    check("a request is approved once", twice.status === 404, `got ${twice.status}`);
    const nameNowTaken = await call(base, "POST", "/access", { body: { name: "cousin", password: "another-long-password-here" } });
    check("an approved name cannot be asked for again", nameNowTaken.status === 409, `got ${nameNowTaken.status}`);

    const stranger = await call(base, "POST", "/access", { body: { name: "stranger", password: "stranger-long-password" } });
    const denied = await call(base, "DELETE", `/accounts/requests/${stranger.body.id}`, { auth: basic });
    check("the admin can deny", denied.status === 200, `got ${denied.status}`);
    const deniedSeen = await call(base, "GET", `/access/${stranger.body.id}`);
    check("the asker can see it was denied", deniedSeen.body.status === "denied", JSON.stringify(deniedSeen.body));
    const deniedIn = await fetch(`${authBase}/auth?scope=catalog`, {
      headers: { authorization: basicFor("stranger", "stranger-long-password"), "x-forwarded-uri": "/opds" },
    });
    check("a denied request signs nobody in", deniedIn.status === 401, `got ${deniedIn.status}`);

    let capped = false;
    for (let i = 0; i < 25; i++) {
      const r = await call(base, "POST", "/access", { body: { name: `flood${i}`, password: "flooding-long-password" } });
      if (r.status === 429) { capped = true; break; }
    }
    check("only so many can wait at once", capped);

    // --- guessing ----------------------------------------------------
    const latecomer = await call(base, "POST", "/accounts", { auth: basic, body: { name: "latecomer" } });
    const guesser = { "x-forwarded-for": "203.0.113.9" };
    let lockedOut = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${authBase}/auth?scope=catalog`, {
        headers: { authorization: basicFor(ADMIN.user, `guess-${i}`), ...guesser },
      });
      if (r.status === 429) { lockedOut = true; break; }
    }
    check("guessing passwords gets locked out", lockedOut);

    const stale = { "x-forwarded-for": "203.0.113.10" };
    let staleLocked = false;
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${authBase}/auth?scope=catalog`, {
        headers: { authorization: basicFor(ADMIN.user, "the-same-old-password"), ...stale },
      });
      if (r.status === 429) { staleLocked = true; break; }
    }
    check("one stale password retried is not a lockout", !staleLocked);

    // A login that already signed in recently is remembered and still
    // works — behind Caddy everyone shares one address, and a guesser
    // should not lock the household out. One not yet seen is refused.
    const guesserRight = await fetch(`${authBase}/auth?scope=catalog`, {
      headers: { authorization: basicFor("latecomer", latecomer.body.password), "x-forwarded-uri": "/opds", ...guesser },
    });
    check("a locked-out address is refused even the right password", guesserRight.status === 429, `got ${guesserRight.status}`);
    // --- media in backups ----------------------------------------------
    {
      const from = join(dir, "mirror-from");
      const to = join(dir, "mirror-to");
      await mkdir(join(from, "clubA"), { recursive: true });
      await writeFile(join(from, "clubA", "photo1"), "one");
      const firstRun = await mirrorMedia(from, to);
      const copied = await readdir(join(to, "clubA"));
      check("backups copy photos and videos", firstRun.copied === 1 && copied.includes("photo1"), JSON.stringify(firstRun));
      const again = await mirrorMedia(from, to);
      check("a second run copies nothing new", again.copied === 0);
      await unlink(join(from, "clubA", "photo1"));
      await mirrorMedia(from, to);
      check("a photo deleted from the group leaves the backup too", !(await readdir(join(to, "clubA"))).includes("photo1"));
      await writeFile(join(from, "clubA", "photo2"), "two");
      await mirrorMedia(from, to);
      const missing = await mirrorMedia(join(dir, "mirror-gone"), to);
      check(
        "a media folder that is not there takes nothing out of the backup",
        missing.removed === 0 && (await readdir(join(to, "clubA"))).includes("photo2"),
        JSON.stringify(missing)
      );
    }

    // --- a server with no Giphy key -------------------------------------
    {
      const offPort = port + 2;
      const offBase = `http://127.0.0.1:${offPort}`;
      await mkdir(join(dir, "off"), { recursive: true });
      const off = spawn(process.execPath, [join(HERE, "server.mjs")], {
        env: {
          ...process.env,
          CLUB_PORT: String(offPort),
          AUTH_PORT: String(authPort + 2),
          CLUB_HOST: "127.0.0.1",
          CLUB_DB: join(dir, "off", "club.db"),
          ADMIN_USERNAME: ADMIN.user,
          ADMIN_PASSWORD: ADMIN.pass,
          BACKUP_INTERVAL_HOURS: "0",
          GIPHY_API_KEY: "",
        },
        stdio: "ignore",
      });
      try {
        for (let i = 0; i < 100; i++) {
          try {
            if ((await fetch(offBase + "/healthz")).ok) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 50));
        }
        const og = await call(offBase, "POST", "/clubs", { auth: basic, body: { name: "No GIFs" } });
        const ogView = await call(offBase, "GET", `/clubs/${og.body.club.id}`, { token: og.body.token });
        check("without a key the group says there are no GIFs", ogView.body.features?.gifs === false, JSON.stringify(ogView.body.features));
        const ogSearch = await call(offBase, "GET", `/clubs/${og.body.club.id}/gifs?q=hi`, { token: og.body.token });
        check("without a key GIF search is off", ogSearch.status === 404, `got ${ogSearch.status}`);

        // Wrong codes are limited; right ones are not. On this second
        // server, so the lockout cannot spill into the tests above.
        const ogInvite = await call(offBase, "POST", `/clubs/${og.body.club.id}/invites`, {
          token: og.body.token,
          body: { uses: 50 },
        });
        let goodJoins = 0;
        for (let i = 0; i < 12; i++) {
          const r = await call(offBase, "POST", "/join", { body: { code: ogInvite.body.code, displayName: `Guest ${i}` } });
          if (r.status === 201) goodJoins++;
        }
        check("a dozen people can join in a row", goodJoins === 12, `${goodJoins} joined`);
        for (let i = 0; i < 10; i++) {
          await call(offBase, "POST", i % 2 ? "/join" : "/join/preview", { body: { code: `WRONG${i}`, displayName: "Guesser" } });
        }
        const lockedPeek = await call(offBase, "POST", "/join/preview", { body: { code: ogInvite.body.code } });
        check("ten wrong codes stop looking", lockedPeek.status === 429, `got ${lockedPeek.status}`);
        const lockedJoin = await call(offBase, "POST", "/join", { body: { code: ogInvite.body.code, displayName: "Late" } });
        check("and joining, even with a right one", lockedJoin.status === 429, `got ${lockedJoin.status}`);
      } finally {
        off.kill("SIGTERM");
      }
    }
  } finally {
    child.kill("SIGTERM");
    giphy.server.close();
    await rm(dir, { recursive: true, force: true });
  }

  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
};

await main();
