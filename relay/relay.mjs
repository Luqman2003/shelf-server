// Shelf — the push relay.
//
// Apple only takes a notification from whoever holds the app's signing
// key, and that key cannot be handed to every person who runs a
// shelf-server. So one small service holds it, and the groups' servers
// ask it to pass a notification on.
//
// It is built to know as little as it can. What a notification says is
// encrypted by the group's server for one phone, so all this ever holds
// is something it cannot read. It keeps no list of phones either: a
// phone's address is sealed into a handle only this service can open,
// and the group's server keeps the handle. There is no database, and
// nothing about a request is logged.

import { createCipheriv, createDecipheriv, createHash, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { connect } from "node:http2";

const APNS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/// A handle stops working after this, which is what ends one that a
/// server kept after its group was left. The app renews well before.
const HANDLE_DAYS = 90;

/// Apple refuses a payload over 4096 bytes. The rest is the wrapping.
const MAX_SEALED = 3500;
const MAX_BODY = 8192;

const b64 = (buffer) => buffer.toString("base64url");
const json = (value) => Buffer.from(JSON.stringify(value));

/// Counts in memory: a limit that forgets on restart is still a limit,
/// and writing down who was counted would be a log of who reads when.
function limiter(limit, windowMs) {
  const seen = new Map();
  return (key) => {
    const at = Date.now();
    if (seen.size > 20_000) {
      for (const [k, v] of seen) if (v.until <= at) seen.delete(k);
    }
    let entry = seen.get(key);
    if (!entry || entry.until <= at) seen.set(key, (entry = { n: 0, until: at + windowMs }));
    return ++entry.n <= limit;
  };
}

export function createRelay({
  key, keyID, teamID, topics, secret,
  trustProxy = false,
  hosts = APNS,
  perDeviceHour = 120,
  registersPerTenMinutes = 60,
}) {
  const signingKey = createPrivateKey(key);
  const sealingKey = Buffer.from(hkdfSync("sha256", secret, "", "shelf-relay-handle-v1", 32));
  const allowed = new Set(topics);
  const deviceOK = limiter(perDeviceHour, 3600_000);
  const registerOK = limiter(registersPerTenMinutes, 600_000);

  // --- handles ---------------------------------------------------------

  function seal(value) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", sealingKey, nonce);
    return b64(Buffer.concat([nonce, cipher.update(json(value)), cipher.final(), cipher.getAuthTag()]));
  }

  function open(handle) {
    try {
      const raw = Buffer.from(handle, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", sealingKey, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(-16));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString());
    } catch {
      return null;
    }
  }

  // --- Apple -----------------------------------------------------------

  // Apple wants one token reused for between twenty minutes and an
  // hour, and refuses a service that signs a new one each time.
  let jwt = null;
  function providerToken() {
    const at = Math.floor(Date.now() / 1000);
    if (jwt && at - jwt.at < 45 * 60) return jwt.value;
    const head = b64(json({ alg: "ES256", kid: keyID }));
    const claims = b64(json({ iss: teamID, iat: at }));
    const signature = sign("sha256", Buffer.from(`${head}.${claims}`), { key: signingKey, dsaEncoding: "ieee-p1363" });
    jwt = { at, value: `${head}.${claims}.${b64(signature)}` };
    return jwt.value;
  }

  const sessions = new Map();
  function session(host) {
    const held = sessions.get(host);
    if (held && !held.closed && !held.destroyed) return held;
    const made = connect(host);
    // Without a listener, Apple hanging up would end the process.
    made.on("error", () => made.destroy());
    made.on("goaway", () => made.close());
    made.setTimeout(10 * 60_000, () => made.close());
    made.unref();
    sessions.set(host, made);
    return made;
  }

  function send(to, payload) {
    return new Promise((resolve, reject) => {
      const stream = session(to.s ? hosts.sandbox : hosts.production).request({
        ":method": "POST",
        ":path": `/3/device/${to.t}`,
        authorization: `bearer ${providerToken()}`,
        "apns-topic": to.b,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 86_400),
      });
      let status = 0;
      let text = "";
      stream.setEncoding("utf8");
      stream.setTimeout(10_000, () => stream.destroy(new Error("Apple did not answer")));
      stream.on("response", (headers) => (status = headers[":status"]));
      stream.on("data", (chunk) => (text += chunk));
      stream.on("error", reject);
      stream.on("end", () => {
        let reason = "";
        try {
          reason = JSON.parse(text).reason ?? "";
        } catch {}
        resolve({ status, reason });
      });
      stream.end(JSON.stringify(payload));
    });
  }

  // --- requests --------------------------------------------------------

  async function read(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return null;
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString());
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function answer(res, status, body) {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function caller(req) {
    // The last address is the one the proxy itself saw. Any before it
    // are whatever the caller chose to write.
    const forwarded = trustProxy && String(req.headers["x-forwarded-for"] ?? "").split(",").pop().trim();
    return forwarded || req.socket.remoteAddress || "";
  }

  async function handle(req, res) {
    const path = new URL(req.url, "http://localhost").pathname;
    if (req.method === "GET" && path === "/healthz") return answer(res, 200, { ok: true });

    // A phone trades its address with Apple for a handle to give one
    // group's server. One handle per group, so two servers comparing
    // theirs cannot tell they have the same person.
    if (req.method === "POST" && path === "/register") {
      if (!registerOK(caller(req))) return answer(res, 429, { error: "too many requests" });
      const body = await read(req);
      if (!/^[0-9a-f]{64,200}$/i.test(body?.token ?? "")) return answer(res, 400, { error: "not a device token" });
      if (!allowed.has(body.topic)) return answer(res, 400, { error: "not an app this relay serves" });
      const expiresAt = Date.now() + HANDLE_DAYS * 86_400_000;
      const sealed = seal({ t: body.token.toLowerCase(), b: body.topic, s: body.sandbox === true, x: expiresAt });
      return answer(res, 201, { handle: sealed, expiresAt });
    }

    if (req.method === "POST" && path === "/push") {
      const body = await read(req);
      if (typeof body?.handle !== "string" || typeof body.box !== "string" || typeof body.sealed !== "string"
        || !/^[A-Za-z0-9_-]{8,64}$/.test(body.box) || !/^[A-Za-z0-9_-]+$/.test(body.sealed)) {
        return answer(res, 400, { error: "handle, box and sealed are required" });
      }
      if (body.sealed.length > MAX_SEALED) return answer(res, 413, { error: "too long" });
      const to = open(body.handle);
      // Gone, so the server asking drops it and stops asking.
      if (!to || to.x < Date.now() || !allowed.has(to.b)) return answer(res, 410, { error: "that handle has ended" });
      if (!deviceOK(createHash("sha256").update(to.t).digest("base64"))) {
        return answer(res, 429, { error: "too many for this phone" });
      }

      let result;
      try {
        result = await send(to, {
          aps: {
            // What shows if the phone cannot open the sealed part.
            alert: { title: "Shelf", body: "Something new in one of your groups" },
            sound: "default",
            "mutable-content": 1,
          },
          box: body.box,
          sealed: body.sealed,
        });
      } catch {
        return answer(res, 502, { error: "could not reach Apple" });
      }
      if (result.status === 200) return answer(res, 200, { sent: true });
      if (result.status === 410 || result.reason === "BadDeviceToken" || result.reason === "DeviceTokenNotForTopic") {
        return answer(res, 410, { error: "that phone no longer takes these" });
      }
      // Anything else is this service's own setup: a wrong key, say. The
      // reason is Apple's word for it and names nobody.
      console.error(`apple refused: ${result.status} ${result.reason}`);
      return answer(res, 502, { error: "Apple refused it" });
    }

    return answer(res, 404, { error: "not found" });
  }

  return {
    handle: (req, res) =>
      handle(req, res).catch(() => {
        if (!res.headersSent) answer(res, 400, { error: "bad request" });
      }),
    close: () => sessions.forEach((held) => held.destroy()),
  };
}
