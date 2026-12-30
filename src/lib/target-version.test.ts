import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchTargetVersion, TargetVersionError, type TargetRequest } from "./target-version";

const common = require("./common") as typeof import("./common");
const request: TargetRequest = { owner: "scoped-org", os: "linux", arch: "amd64", variant: "bravo", apiKey: "test-key" };
const asset = {
  asset_name: "harden-runner-bravo_1.9.1_linux_amd64.tar.gz",
  checksum: `sha256:${"a".repeat(64)}`,
  primary_download_url: "https://releases.example/agent",
  fallback_download_url: "https://mirror.example/agent",
};

for (const [tuple, tag, assetName] of [
  [{ os: "linux", arch: "amd64", variant: "bravo" }, "v1.9.1", asset.asset_name],
  [{ os: "linux", arch: "arm64", variant: "alpha" }, "v1.9.1", "harden-runner_1.9.1_linux_arm64.tar.gz"],
  [{ os: "windows", arch: "amd64", variant: "default" }, "v1.0.7-win", "harden-runner-agent-windows_1.0.7_windows_amd64.tar.gz"],
] as const) {
  test(`uses the authenticated policy target for ${tuple.os}/${tuple.arch}/${tuple.variant}`, async (t) => {
    const selected = { ...asset, asset_name: assetName };
    const get = t.mock.method(common, "getWithRetry", async (url: URL, options: { headers: Record<string, string> }) => {
      assert.match(url.pathname, /\/github\/scoped-org\/harden-runner-agent\/target-version$/);
      assert.equal(url.protocol, "https:");
      assert.deepEqual(Object.fromEntries(url.searchParams), tuple);
      assert.equal(options.headers.Authorization, "vm-api-key test-key");
      return { statusCode: 200, body: JSON.stringify({ tag, assets: [selected] }) };
    });
    assert.deepEqual(await fetchTargetVersion({ ...request, ...tuple }), { tag, asset: selected });
    assert.equal(get.mock.callCount(), 1);
  });
}

for (const [statusCode, apiCode, expectedCode] of [
  [409, "TARGET_UNAVAILABLE", "TARGET_UNAVAILABLE"],
  [409, "UNKNOWN_CONFLICT", "HTTP_ERROR"],
  [503, "TARGET_UNAVAILABLE", "HTTP_ERROR"],
] as const) {
  test(`classifies target lookup failure ${statusCode}/${apiCode} as ${expectedCode}`, async (t) => {
    const get = t.mock.method(common, "getWithRetry", async () => ({ statusCode, body: JSON.stringify({ code: apiCode }) }));
    await assert.rejects(fetchTargetVersion(request), (error) =>
      error instanceof TargetVersionError && error.code === expectedCode && error.statusCode === statusCode);
    assert.equal(get.mock.callCount(), 1);
  });
}

for (const [reason, assets] of [
  ["wrong version", [{ ...asset, asset_name: asset.asset_name.replace("1.9.1", "1.9.9") }]],
  ["duplicate match", [asset, asset]],
  ["invalid checksum", [{ ...asset, checksum: "sha256:abc" }]],
  ["insecure mirror", [{ ...asset, fallback_download_url: "http://mirror.example/agent" }]],
] as const) {
  test(`rejects a target with ${reason}`, async (t) => {
    t.mock.method(common, "getWithRetry", async () => ({ statusCode: 200, body: JSON.stringify({ tag: "v1.9.1", assets }) }));
    await assert.rejects(fetchTargetVersion(request), { code: "INVALID_TARGET" });
  });
}
