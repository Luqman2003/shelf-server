#!/usr/bin/env node
// Shelf — end-to-end check of the club service.
//
// Runs the real server against a throwaway database and drives it over
// HTTP, so what is tested is what a phone would actually get: status
// codes, tokens, and the refusals. No mocks.
//
//   node club/test.mjs

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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

async function call(base, method, path, { token, body, auth } = {}) {
  const headers = { "content-type": "application/json" };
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

const main = async () => {
  const dir = await mkdtemp(join(tmpdir(), "shelf-club-"));
  const port = 3100 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [join(HERE, "server.mjs")], {
    env: {
      ...process.env,
      CLUB_PORT: String(port),
      CLUB_HOST: "127.0.0.1",
      CLUB_DB: join(dir, "club.db"),
      ADMIN_USERNAME: ADMIN.user,
      ADMIN_PASSWORD: ADMIN.pass,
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
    check("club creation needs the host credential", noAuth.status === 401, `got ${noAuth.status}`);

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
    check("code is readable aloud", /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code || ""), code);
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
  } finally {
    child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }

  console.log(`\n  ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
};

await main();
