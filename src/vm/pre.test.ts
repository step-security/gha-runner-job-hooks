import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../lib/config";
import { runVmPreJobHook } from "./pre";

const artifacts = require("./artifacts") as typeof import("./artifacts");
const context = require("./context") as typeof import("./context");
const release = require("./release") as typeof import("./release");
const runtime = require("./runtime") as typeof import("./runtime");
const linux = require("../linux/v2") as typeof import("../linux/v2");
const policy = require("../lib/policy") as typeof import("../lib/policy");
const registryCleanup = require("../lib/secure-registry/cleanup") as typeof import("../lib/secure-registry/cleanup");
const registrySetup = require("../lib/secure-registry/setup") as typeof import("../lib/secure-registry/setup");

for (const previousRuntime of [true, false]) {
  test(`pre clears job artifacts once ${previousRuntime ? "after stopping the previous runtime" : "after legacy install checks"}`, async (t) => {
    const calls: string[] = [];
    const apiKey = Config.agent.apiKey;
    Object.assign(Config.agent, { apiKey: "test-key" });
    t.after(() => Object.assign(Config.agent, { apiKey }));
    t.mock.method(context, "getVmJobContext", () => ({
      kind: "alpha", config: "agent.json", owner: "org", attempt: "1",
      ctx: { repo: "repo", workflow: "build.yml", runId: "42" },
    }));
    t.mock.method(context, "jobConfig", () => ({}));
    t.mock.method(artifacts, "openRoot", () => true);
    t.mock.method(artifacts, "readRuntime", () => previousRuntime ? { kind: "alpha", custom: false, tag: "old" } : undefined);
    t.mock.method(artifacts, "cleanupArtifacts", () => { calls.push("clean artifacts"); });
    t.mock.method(artifacts, "writeJobFile", () => { calls.push("write config"); });
    t.mock.method(linux, "stopLinux", async () => { calls.push("stop previous"); });
    t.mock.method(release, "prepareRelease", async () => null);
    t.mock.method(release, "installRelease", async () => { calls.push("install"); });
    t.mock.method(policy, "fetchPolicyStoreConfig", async () => ({ status: "error", runPolicyEvaluation: null }));
    t.mock.method(registryCleanup, "cleanupSecureRegistry", async () => { calls.push("clean registry"); });
    t.mock.method(registrySetup, "setupSecureRegistry", async () => { calls.push("setup registry"); });
    t.mock.method(runtime, "startAgent", async () => { calls.push("start"); });

    await runVmPreJobHook();

    const prep = previousRuntime ? ["stop previous", "clean artifacts", "install"] : ["install", "clean artifacts"];
    assert.deepEqual(calls, [...prep, "clean registry", "write config", "start", "setup registry"]);
  });
}
