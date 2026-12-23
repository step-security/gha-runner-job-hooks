import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { downloadVerifiedArchive } from "./agent-release";

const common = require("./common") as typeof import("./common");

test("tries the fallback mirror for the same asset after a checksum mismatch", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "agent-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, "agent.tar.gz");
  const primary = "https://example.com/primary";
  const fallback = "https://example.com/fallback";
  const calls: string[] = [];
  t.mock.method(common, "httpDownload", async (url: string, file: string) => {
    calls.push(url);
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, url === primary ? "wrong archive" : "expected archive");
  });
  await downloadVerifiedArchive({
    asset_name: "agent.tar.gz", primary_download_url: primary, fallback_download_url: fallback,
    checksum: `sha256:${createHash("sha256").update("expected archive").digest("hex")}`,
  }, archive);
  assert.deepEqual(calls, [primary, fallback]);
  assert.equal(fs.readFileSync(archive, "utf8"), "expected archive");
});
