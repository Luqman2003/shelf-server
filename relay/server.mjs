#!/usr/bin/env node
// Runs the relay. See relay.mjs for what it is.

import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { createRelay } from "./relay.mjs";

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`${name} is not set. See relay/README.md.`);
    process.exit(1);
  }
  return value;
}

const relay = createRelay({
  key: readFileSync(need("APNS_KEY_FILE"), "utf8"),
  keyID: need("APNS_KEY_ID"),
  teamID: need("APNS_TEAM_ID"),
  topics: need("APNS_TOPICS").split(",").map((t) => t.trim()).filter(Boolean),
  secret: need("RELAY_SECRET"),
  trustProxy: process.env.TRUST_PROXY === "true",
});

const port = Number(process.env.PORT || 3010);
const server = createServer(relay.handle);
server.requestTimeout = 15_000;
server.listen(port, process.env.HOST || "0.0.0.0", () => console.log(`push relay on port ${port}`));
