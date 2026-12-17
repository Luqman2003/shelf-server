#!/usr/bin/env node
// Shelf — end-to-end check of the push relay, against a stand-in Apple.
//
//   node relay/test.mjs

import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createApple } from "node:http2";

import { createRelay } from "./relay.mjs";

let passed = 0;
let failed = 0;
function check(label, ok, detail = "") {
  ok ? passed++ : failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? ` — ${detail}` : ""}`);
}

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });

const asked = [];
let next = { status: 200 };
const apple = createApple();
apple.on("stream", (stream, headers) => {
  let text = "";
  stream.on("data", (chunk) => (text += chunk));
  stream.on("end", () => {
    asked.push({ headers, body: JSON.parse(text) });
    stream.respond({ ":status": next.status });
    stream.end(next.reason ? JSON.stringify({ reason: next.reason }) : "");
  });
});
await new Promise((r) => apple.listen(0, "127.0.0.1", r));
const appleBase = `http://127.0.0.1:${apple.address().port}`;

const options = {
  key: privateKey.export({ type: "pkcs8", format: "pem" }),
  keyID: "KEYID12345",
  teamID: "TEAMID1234",
  topics: ["app.one", "app.two"],
  secret: "a-test-secret",
  hosts: { production: appleBase, sandbox: appleBase },
  perDeviceHour: 5,
  registersPerTenMinutes: 12,
};

async function start(extra = {}) {
  const relay = createRelay({ ...options, ...extra });
  const server = createServer(relay.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { base, post, stop: () => { relay.close(); server.close(); server.closeAllConnections(); } };
}

const quiet = console.error;
const said = [];
console.error = (line) => said.push(line);

const one = await start();
const token = "ab".repeat(32);

const made = await one.post("/register", { token, topic: "app.one", sandbox: true });
check("a phone gets a handle", made.status === 201 && made.body.expiresAt > Date.now(), JSON.stringify(made));
check("the handle does not show the phone's address", !Buffer.from(made.body.handle, "base64url").toString("latin1").includes(token));
const again = await one.post("/register", { token, topic: "app.one" });
check("two handles for one phone look unrelated", again.body.handle !== made.body.handle);
check("another app is refused", (await one.post("/register", { token, topic: "app.other" })).status === 400);
check("nonsense for a token is refused", (await one.post("/register", { token: "../x", topic: "app.one" })).status === 400);

const push = { handle: made.body.handle, box: "box-for-ana", sealed: "c2VhbGVk" };
const sent = await one.post("/push", push);
check("a notification goes through", sent.status === 200, JSON.stringify(sent));
const { headers, body } = asked.at(-1);
check("to that phone, for that app", headers[":path"] === `/3/device/${token}` && headers["apns-topic"] === "app.one");
check("as one the phone may rewrite", body.aps["mutable-content"] === 1 && body.box === push.box && body.sealed === push.sealed);
const [h, c, s] = headers.authorization.replace("bearer ", "").split(".");
const claims = JSON.parse(Buffer.from(c, "base64url"));
check("signed the way Apple wants",
  claims.iss === options.teamID && JSON.parse(Buffer.from(h, "base64url")).kid === options.keyID &&
  verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), dsaEncoding: "ieee-p1363" },
    Buffer.from(s, "base64url")));
await one.post("/push", push);
check("with the same signature reused", asked.at(-1).headers.authorization === headers.authorization);

check("a made-up handle has ended", (await one.post("/push", { ...push, handle: "bm90IG9uZQ" })).status === 410);
const bent = Buffer.from(made.body.handle, "base64url");
bent[20] ^= 1;
check("so has one that was altered", (await one.post("/push", { ...push, handle: bent.toString("base64url") })).status === 410);
check("too long is refused", (await one.post("/push", { ...push, sealed: "a".repeat(3501) })).status === 413);
check("far too long is too", (await one.post("/push", "x".repeat(20_000))).status === 400);
check("a push with no box is refused", (await one.post("/push", { handle: push.handle, sealed: "aa" })).status === 400);

next = { status: 410, reason: "Unregistered" };
check("a phone that deleted the app is reported gone", (await one.post("/push", push)).status === 410);
next = { status: 403, reason: "InvalidProviderToken" };
const wrong = await one.post("/push", push);
check("our own mistake is not blamed on the phone", wrong.status === 502);
check("and the log names nobody", said.length === 1 && !said[0].includes(token) && !said[0].includes(push.handle), said.join());
next = { status: 200 };
check("one phone can only be sent so many", (await one.post("/push", push)).status === 200 && (await one.post("/push", push)).status === 429);
one.stop();

// The limit on a phone is in memory; its handle has to outlive that.
const two = await start();
check("a handle survives a restart", (await two.post("/push", push)).status === 200);
let refused = 0;
for (let i = 0; i < 14; i++) {
  if ((await two.post("/register", { token, topic: "app.one" })).status === 429) refused++;
}
check("registering is limited", refused === 2, `${refused}`);
two.stop();

const other = await start({ secret: "another-secret" });
check("another relay cannot open it", (await other.post("/push", push)).status === 410);
other.stop();

const proxied = await start({ trustProxy: true, registersPerTenMinutes: 1 });
const from = (ip) => proxied.post("/register", { token, topic: "app.one" }, { "x-forwarded-for": `9.9.9.9, ${ip}` });
check("behind a proxy, callers are counted apart", (await from("1.1.1.1")).status === 201 && (await from("2.2.2.2")).status === 201);
check("and cannot pretend to be someone else", (await from("1.1.1.1")).status === 429);
proxied.stop();

const nobody = await start({ hosts: { production: "http://127.0.0.1:1", sandbox: "http://127.0.0.1:1" } });
check("Apple being out of reach is said, not fatal", (await nobody.post("/push", push)).status === 502);
check("and the relay is still there", (await fetch(nobody.base + "/healthz")).ok);
nobody.stop();

console.error = quiet;
apple.close();
console.log(`\n  ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
