import { strict as assert } from "assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { ReleaseAsset } from "../lib/agent-release";

test("Linux installs clean staging and preserve the existing binary where possible", { skip: process.platform === "win32" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "step-legacy-install-test-"));
  const oldTmp = process.env.TMPDIR;
  const oldRoot = process.env.STEP_AGENT_ROOT;
  const oldBaked = process.env.STEP_AGENT_BAKED;
  try {
    const root = path.join(tmp, "agent-root");
    const source = path.join(tmp, "release");
    fs.mkdirSync(root);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "agent"), "new binary");
    const arch = process.arch === "x64" ? "amd64" : "arm64";
    const archive = path.join(root, `harden-runner-bravo_1.0.0_linux_${arch}.tar.gz`);
    execFileSync("tar", ["-czf", archive, "-C", source, "agent"]);

    const destination = path.join(tmp, "existing-binary");
    const binary = path.join(root, "agent");
    process.env.TMPDIR = tmp;
    process.env.STEP_AGENT_ROOT = root;
    process.env.STEP_AGENT_BAKED = "true";
    const { installAgent } = await import("./install");

    const bakedFallback = { source: "baked-fallback" } as const;
    assert.equal(await installAgent("bravo", bakedFallback), false);
    fs.writeFileSync(`${archive}.sha256`, "0".repeat(64));
    assert.equal(await installAgent("bravo", bakedFallback), false);
    assert.equal(fs.existsSync(binary), false);
    const digest = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
    fs.writeFileSync(`${archive}.sha256`, digest);
    assert.equal(await installAgent("bravo", bakedFallback), true);
    assert.equal(fs.readFileSync(binary, "utf8"), "new binary");
    fs.unlinkSync(binary);

    fs.unlinkSync(`${archive}.sha256`);
    fs.writeFileSync(destination, "old binary");
    fs.symlinkSync(destination, binary);
    assert.equal(await installAgent("bravo", { source: "legacy" }), true);
    assert.equal(fs.readlinkSync(binary), destination);
    assert.equal(fs.readFileSync(destination, "utf8"), "new binary");

    const release = await import("../lib/agent-release");
    t.mock.method(release, "downloadVerifiedArchive", async (_asset: ReleaseAsset, dest: string) => {
      fs.copyFileSync(archive, dest);
      return true;
    });
    const beforeReplace = t.mock.fn();
    assert.equal(await installAgent("bravo", {
      source: "target",
      asset: {
        asset_name: path.basename(archive),
        checksum: `sha256:${digest}`,
        primary_download_url: "https://example.test/archive",
      },
      installServiceUnit: true,
      beforeReplace,
    }), true);
    assert.equal(beforeReplace.mock.callCount(), 0);
    assert.equal(fs.readlinkSync(binary), destination);
    assert.ok(!fs.readdirSync(tmp).some((entry) => entry.startsWith("step-agent-")));
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    if (oldRoot === undefined) delete process.env.STEP_AGENT_ROOT;
    else process.env.STEP_AGENT_ROOT = oldRoot;
    if (oldBaked === undefined) delete process.env.STEP_AGENT_BAKED;
    else process.env.STEP_AGENT_BAKED = oldBaked;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
