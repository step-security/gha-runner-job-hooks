import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Config } from "../lib/config";
import { runVmPreJobHook } from "./pre";

const artifacts = require("./artifacts") as typeof import("./artifacts");
const context = require("./context") as typeof import("./context");
const release = require("./release") as typeof import("./release");
const runtime = require("./runtime") as typeof import("./runtime");
const linux = require("../linux/vm-agent") as typeof import("../linux/vm-agent");
const policy = require("../lib/policy") as typeof import("../lib/policy");
const registryCleanup = require("../lib/secure-registry/cleanup") as typeof import("../lib/secure-registry/cleanup");
const registrySetup = require("../lib/secure-registry/setup") as typeof import("../lib/secure-registry/setup");
const markers = require("../lib/markers") as typeof import("../lib/markers");
const common = require("../lib/common") as typeof import("../lib/common");
const files = require("../lib/files") as typeof import("../lib/files");

for (const previousRuntime of [true, false]) {
  test(`pre clears job artifacts once ${previousRuntime ? "after stopping the previous runtime" : "after legacy install checks"}`, async (t) => {
    const calls: string[] = [];
    mockIdentity(t, "test-customer", "test-key");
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

for (const { customer, apiKey, missing, policyChecks } of [
  { customer: "  ", apiKey: "test-key", missing: "STEP_CUSTOMER", policyChecks: 1 },
  { customer: "test-customer", apiKey: "  ", missing: "STEP_API_KEY", policyChecks: 0 },
  { customer: "", apiKey: "", missing: "STEP_CUSTOMER, STEP_API_KEY", policyChecks: 0 },
]) {
  test(`pre skips staging and startup without ${missing}`, async (t) => {
    mockIdentity(t, customer, apiKey);
    t.mock.method(artifacts, "openRoot", () => assert.fail("Must not open agent directory"));
    t.mock.method(release, "prepareRelease", () => assert.fail("Must not fetch a release"));
    t.mock.method(runtime, "startAgent", () => assert.fail("Must not start the agent"));
    const check = t.mock.method(policy, "fetchPolicyStoreConfig", async () => ({ status: "not_found", runPolicyEvaluation: null }));

    await assert.rejects(runVmPreJobHook(), { message: `Hook settings are missing: ${missing}` });
    assert.equal(check.mock.callCount(), policyChecks);
  });
}

for (const acknowledged of [true, false]) {
  test(`Windows checks run policy, starts in audit, and ${acknowledged ? "consumes the marker acknowledgment" : "continues if the marker times out"}`, async (t) => {
    const calls: string[] = [];
    let correlationId: string;
    mockIdentity(t, "test-customer", "test-key", "windows");
    t.mock.method(artifacts, "openRoot", () => true);
    t.mock.method(artifacts, "readRuntime", () => undefined);
    t.mock.method(artifacts, "cleanupArtifacts", () => {});
    t.mock.method(artifacts, "writeJobFile", (_path: string, config: ReturnType<typeof context.jobConfig>) => {
      assert.equal(config.egress_policy, "audit");
      assert.equal(config.denied_endpoints, "");
      calls.push("config");
    });
    t.mock.method(release, "prepareRelease", async () => null);
    t.mock.method(release, "installRelease", async () => {});
    t.mock.method(policy, "fetchPolicyStoreConfig", () => assert.fail("Agent should fetch the endpoints"));
    t.mock.method(policy, "fetchWorkflowPolicyCheck", (params: Parameters<typeof policy.fetchWorkflowPolicyCheck>[0]) => {
      assert.equal(params.owner, "customer::server::org");
      assert.equal(params.runAttempt, "2");
      correlationId = params.correlationId;
      calls.push("check");
      // Send the marker even when the public metadata check finds no endpoint policy.
      return { hasPolicy: false, secureRegistryEnabled: true, runPolicyEvaluation: null };
    });
    t.mock.method(runtime, "startAgent", async () => { calls.push("start"); });
    t.mock.method(markers, "emitWindowsMarker", (marker: string) => {
      const prefix = "step_policy_prejob_";
      assert.ok(marker.startsWith(prefix));
      assert.equal(Buffer.from(marker.slice(prefix.length), "base64").toString(), `customer::server::org/repo/build.yml/42|${correlationId}`);
      calls.push("marker");
    });
    const checkReadyPath = (file: string) => assert.equal(file, `C:\\agent\\prejob_policy_ready_${correlationId}.json`);
    t.mock.method(common, "waitForFile", async (file: string) => {
      checkReadyPath(file);
      calls.push("wait");
      return acknowledged;
    });
    t.mock.method(files, "removeFileIfExists", (file: string) => { checkReadyPath(file); calls.push("remove acknowledgment"); });
    t.mock.method(registryCleanup, "cleanupSecureRegistry", async () => {});
    t.mock.method(registrySetup, "setupSecureRegistry", async (options: { enabled: boolean }) => {
      assert.equal(options.enabled, true);
      calls.push("setup registry");
    });

    await runVmPreJobHook();
    assert.deepEqual(calls, ["check", "config", "start", "marker", "wait", ...(acknowledged ? ["remove acknowledgment"] : []), "setup registry"]);
  });
}

function mockIdentity(t: TestContext, customer: string, apiKey: string, kind = "alpha"): void {
  const original = { customer: Config.agent.customer, apiKey: Config.agent.apiKey };
  Object.assign(Config.agent, { customer, apiKey });
  t.after(() => Object.assign(Config.agent, original));
  t.mock.method(context, "getVmJobContext", (settings: import("./context").VmRunnerSettings) => ({
    kind, config: "agent.json", settings, persistent: settings.persistent ?? false,
    ...(kind === "windows" ? { owner: "customer::server::org", attempt: "2" } : { owner: "org", attempt: "1" }),
    ctx: { repo: "repo", workflow: "build.yml", runId: "42" },
  }));
}
