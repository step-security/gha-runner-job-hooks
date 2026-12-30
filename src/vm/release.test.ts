import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Config, linuxAgentFiles } from "../lib/config";
import { getGithubRunContext } from "../lib/github-context";
import { TargetVersionError } from "../lib/target-version";
import type { VmJobContext } from "./context";
import { discardCandidate, installRelease, prepareRelease } from "./release";

const linux = require("../linux/vm-agent") as typeof import("../linux/vm-agent");

const target = require("../lib/target-version") as typeof import("../lib/target-version");
const commands = require("./commands") as typeof import("./commands");
const common = require("../lib/common") as typeof import("../lib/common");

test("an unavailable target on an unbaked VM does not stage a public release", async (t) => {
  const { vm, lookup } = fixture(t, false, false);
  await assert.rejects(prepareRelease(vm), { code: "TARGET_UNAVAILABLE" });
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(vm.root), []);
});

test("archive fallback requires the matching sidecar when the target lookup fails", async (t) => {
  const { vm, archive } = fixture(t, true, true);
  fs.writeFileSync(archive, "provisioned archive");
  await assert.rejects(prepareRelease(vm), /requires a .sha256 sidecar/);
  fs.writeFileSync(`${archive}.sha256`, "a".repeat(64));
  await assert.rejects(prepareRelease(vm), /checksum verification failed/);
  fs.writeFileSync(`${archive}.sha256`, createHash("sha256").update("provisioned archive").digest("hex"));
  const staged = await prepareRelease(vm);
  assert.equal(staged?.source, "archive");
  assert.ok(staged && fs.existsSync(staged.binary));
  discardCandidate(staged);
});

test("a baked-only VM reuses the local binary without an archive or API lookup", async (t) => {
  const { vm, archive, lookup } = fixture(t, true, false);
  fs.writeFileSync(vm.files.agentBinary, "provisioned binary", { mode: 0o755 });

  assert.equal(await prepareRelease(vm), null);
  fs.writeFileSync(archive, "unused archive");
  assert.equal(await prepareRelease(vm), null);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(fs.readFileSync(vm.files.agentBinary, "utf8"), "provisioned binary");
});

test("explicit baked-only archive does not need a sidecar or API lookup", async (t) => {
  const { vm, archive, lookup } = fixture(t, true, false);
  fs.writeFileSync(archive, "provisioned archive");
  const staged = await prepareRelease(vm);
  assert.equal(staged?.source, "archive");
  assert.equal(lookup.mock.callCount(), 0);
  discardCandidate(staged);
});

test("custom VM uses its provisioned binary after a generic HTTP lookup failure", async (t) => {
  const { vm } = fixture(t, false, true, new TargetVersionError(503, "HTTP_ERROR"));
  fs.writeFileSync(vm.files.agentBinary, "provisioned binary");
  assert.equal(await prepareRelease({ ...vm, custom: true }), null);
});

test("custom VM fallback keeps the image binary across a successful policy update", async (t) => {
  const { vm: ordinary } = fixture(t, false, true);
  const vm = { ...ordinary, custom: true };
  fs.writeFileSync(vm.files.agentBinary, "provisioned binary");
  const dir = fs.mkdtempSync(join(vm.root, ".agent-stage-"));
  const binary = join(dir, "agent");
  fs.writeFileSync(binary, "updated binary");
  t.mock.method(linux, "prepareLinuxInstall", async () => {});
  const logs: string[] = [];
  t.mock.method(common, "logInfo", (message: string) => { logs.push(message); });

  await installRelease(vm, { dir, binary, source: "target", tag: "v1.9.1" });
  assert.equal(fs.readFileSync(vm.files.agentBinary, "utf8"), "updated binary");

  const fallback = await prepareRelease(vm);
  assert.equal(fallback?.source, "image");
  await installRelease(vm, fallback);
  assert.equal(fs.readFileSync(vm.files.agentBinary, "utf8"), "provisioned binary");
  assert.deepEqual(logs, [
    "event=agent_auto_update_install tag=v1.9.1",
    "event=agent_auto_update_status enabled=true",
  ]);
  discardCandidate(fallback);
});

function fixture(
  t: TestContext,
  baked: boolean,
  autoUpdate: boolean,
  lookupError = new TargetVersionError(409, "TARGET_UNAVAILABLE"),
) {
  const root = fs.mkdtempSync(join(tmpdir(), "vm-release-"));
  const old = { baked: Config.agent.baked, autoUpdate: Config.agent.autoUpdate };
  Object.assign(Config.agent, { baked, autoUpdate });
  t.after(() => {
    fs.rmSync(root, { force: true, recursive: true });
    Object.assign(Config.agent, old);
  });
  const vm: VmJobContext = {
    kind: "alpha", arch: "amd64", root, custom: false, owner: "test-org", settings: Config.agent, persistent: false,
    enterprise: false, ctx: getGithubRunContext(), attempt: "1",
    config: `${root}/agent.json`, state: join(root, ".step-vm-runtime"),
    identityFile: join(root, ".step-vm-identity.json"), pidFile: join(root, "agent.pid"),
    files: linuxAgentFiles(root),
  };
  const lookup = t.mock.method(target, "fetchTargetVersion", async () => {
    throw lookupError;
  });
  t.mock.method(common, "getWithRetry", () => assert.fail("Unexpected public metadata request"));
  t.mock.method(common, "httpDownload", () => assert.fail("Unexpected remote archive download"));
  t.mock.method(commands, "command", (_exe: string, args: string[]) => {
    fs.writeFileSync(join(args[args.length - 1], "agent"), "staged binary");
    return "";
  });
  return { vm, archive: join(root, "harden-runner_1.0.0_linux_amd64.tar.gz"), lookup };
}
