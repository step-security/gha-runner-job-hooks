import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { linuxAgentFiles } from "../lib/config";
import type { Runtime } from "./artifacts";
import { runVmPostJobHook } from "./post";

const artifacts = require("./artifacts") as typeof import("./artifacts");
const context = require("./context") as typeof import("./context");
const common = require("../lib/common") as typeof import("../lib/common");
const files = require("../lib/files") as typeof import("../lib/files");
const summary = require("../lib/summary") as typeof import("../lib/summary");
const registry = require("../lib/secure-registry/cleanup") as typeof import("../lib/secure-registry/cleanup");
const linux = require("../linux/vm-agent") as typeof import("../linux/vm-agent");
const fs = require("node:fs") as typeof import("node:fs");
const correlationId = "12345678-1234-1234-1234-123456789abc";
const tag = `step-vm-v2-${correlationId}`;

for (const kind of ["alpha", "bravo"] as const) {
  test(`nonpersistent ${kind} finalizes by marker without stopping or deleting files`, async (t) => {
    const calls = mockPost(t, { kind, persistent: false });
    await runVmPostJobHook();
    assert.deepEqual(calls, ["marker", "summary", "registry cleanup"]);
  });
}

test("Alpha prints its summary and keeps job files when finalization succeeds but SIGTERM is denied", async (t) => {
  const calls = mockPost(t, { kind: "alpha", persistent: true, denyStop: true });
  await runVmPostJobHook();
  assert.deepEqual(calls, ["marker", "stop", "summary", "registry cleanup"]);
});

for (const persistent of [true, undefined]) {
  test(`Bravo still uploads via shutdown when persistence is ${persistent ?? "not recorded"}`, async (t) => {
    const calls = mockPost(t, { kind: "bravo", persistent });
    await runVmPostJobHook();
    assert.deepEqual(calls, ["stop", "summary", "registry cleanup", "agent cleanup"]);
  });
}

test("nonpersistent Bravo does not stop or clean up when its completion acknowledgment does not match", async (t) => {
  const calls = mockPost(t, { kind: "bravo", persistent: false, wrongAcknowledgment: true });
  await runVmPostJobHook();
  assert.deepEqual(calls, ["marker", "registry cleanup"]);
});

function mockPost(
  t: TestContext,
  options: Pick<Runtime, "kind" | "persistent"> & { denyStop?: boolean; wrongAcknowledgment?: boolean },
): string[] {
  const calls: string[] = [];
  const agentFiles = linuxAgentFiles("/home/agent");
  t.mock.method(context, "getVmJobContext", () => ({ kind: "alpha", owner: "org", files: agentFiles }));
  t.mock.method(artifacts, "openRoot", () => true);
  t.mock.method(artifacts, "readJobCorrelation", () => correlationId);
  t.mock.method(artifacts, "readRuntime", () => ({ kind: options.kind, custom: false, tag, persistent: options.persistent }));
  t.mock.method(artifacts, "cleanupArtifacts", () => { calls.push("agent cleanup"); });
  t.mock.method(registry, "cleanupSecureRegistry", async () => { calls.push("registry cleanup"); });
  t.mock.method(files, "printFileGroup", () => true);
  t.mock.method(summary, "fetchAndAppendSummary", async () => { calls.push("summary"); return { status: "written" }; });
  t.mock.method(linux, "linuxRunning", (_vm: unknown, runtimeTag: string) => {
    assert.equal(runtimeTag, tag);
    return true;
  });
  t.mock.method(linux, "signalLinuxJobEnd", (_vm: unknown, fileSignal: boolean) => {
    assert.equal(fileSignal, false);
    calls.push("marker");
  });
  t.mock.method(linux, "stopLinux", async () => {
    calls.push("stop");
    if (options.denyStop) throw new Error("kill EPERM");
  });
  t.mock.method(common, "waitForCondition", async (predicate: () => boolean) => ({ matched: predicate() }));
  const readFile = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (filename: string, encoding: BufferEncoding) => {
    if (filename !== agentFiles.agentDone) return readFile(filename, encoding);
    if (!calls.includes("marker")) throw Object.assign(new Error("No acknowledgment yet"), { code: "ENOENT" });
    return options.wrongAcknowledgment ? "previous-job" : correlationId;
  });
  return calls;
}
