import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import type { AddressInfo } from "node:net";

import { getWithRetry } from "./common";

test("release lookup retries when a response closes before the full body", { timeout: 3000 }, async () => {
  let attempts = 0;
  const server = createServer((_req, res) => {
    if (++attempts === 1) {
      res.writeHead(200, { "Content-Length": 100 });
      res.write("partial", () => res.destroy());
      return;
    }
    res.end("complete");
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const result = await getWithRetry(`http://127.0.0.1:${port}`, {
      maxAttempts: 2,
      retryDelayMs: 0,
      timeoutMs: 1000,
    });
    assert.deepEqual(result, { statusCode: 200, body: "complete" });
    assert.equal(attempts, 2);
  } finally {
    server.close();
  }
});
