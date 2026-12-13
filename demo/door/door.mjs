// Passes connections to Caddy, and does nothing else.
//
// A container whose port is published can always reach out as well. Caddy
// and everything behind it deal with what strangers send, so none of them
// may be that container. This one is, and it never looks at a byte.

import { createServer, connect } from "node:net";
import { pipeline } from "node:stream";

const server = createServer((from) => {
  const to = connect(80, "caddy");
  pipeline(from, to, () => {});
  pipeline(to, from, () => {});
});
server.maxConnections = 500;
server.listen(80, "0.0.0.0");
