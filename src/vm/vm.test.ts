import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../lib/config";
import { getGithubRunContext } from "../lib/github-context";
import { jobConfig, normalizeAgentRoot, selectKind, selectVmV2 } from "./context";
import { releaseAssetMatches, releaseStrategy } from "./release";
import { completionSignal } from "./runtime";

test("VM v2 opt-in applies only to Linux and Windows standalone VM modes", () => {
  assert.equal(selectVmV2(false, "linux", "vm", false), false);
  assert.equal(selectVmV2(true, "linux", "vm", false), true);
  assert.equal(selectVmV2(true, "win32", "custom-vm", false), true);
  assert.equal(selectVmV2(true, "linux", "k8s", false), false);
  assert.equal(selectVmV2(true, "linux", "vm", true), false);
  assert.equal(selectVmV2(true, "darwin", "vm", false), false);
});

test("selects Alpha by default, Bravo for persistent Linux or CodeBuild, Windows for Windows", () => {
  assert.equal(selectKind(false, false, false), "alpha");
  assert.equal(selectKind(false, true, false), "bravo");
  assert.equal(selectKind(false, false, true), "bravo");
  assert.equal(selectKind(true, true, true), "windows");
});

test("explicit Linux variant is independent of persistence and does not override Windows or CodeBuild", () => {
  assert.equal(selectKind(false, true, false, "alpha"), "alpha");
  assert.equal(selectKind(false, false, false, "bravo"), "bravo");
  assert.equal(selectKind(false, true, true, "alpha"), "bravo");
  assert.equal(selectKind(true, false, false, "alpha"), "windows");
  assert.throws(() => selectKind(false, true, false, "unknown"), /STEP_AGENT_VARIANT must be alpha or bravo/);
});

test("agent roots must be absolute, dedicated directories", () => {
  assert.throws(() => normalizeAgentRoot("agent", false), /STEP_AGENT_ROOT must be an absolute path/);
  assert.throws(() => normalizeAgentRoot("/", false), /not the filesystem root/);
  assert.throws(() => normalizeAgentRoot("D:agent", true), /STEP_AGENT_ROOT_WINDOWS must be an absolute path/);
  assert.throws(() => normalizeAgentRoot("D:\\", true), /not the filesystem root/);
});

test("selects a release asset by variant, platform, and architecture", () => {
  assert.equal(releaseAssetMatches("harden-runner_1.9.3_linux_amd64.tar.gz", "alpha", "amd64"), true);
  assert.equal(releaseAssetMatches("harden-runner-bravo_1.9.3_linux_arm64.tar.gz", "bravo", "arm64"), true);
  assert.equal(releaseAssetMatches("harden-runner-agent-windows_1.0.7_windows_amd64.tar.gz", "windows", "amd64"), true);
  assert.equal(releaseAssetMatches("harden-runner-bravo_1.9.3_linux_amd64.tar.gz", "alpha", "amd64"), false);
  assert.equal(releaseAssetMatches("harden-runner_1.9.3_linux_arm64.tar.gz", "alpha", "amd64"), false);
  assert.equal(releaseAssetMatches("../harden-runner_1.9.3_linux_amd64.tar.gz", "alpha", "amd64"), false);
});

test("custom images and ordinary baked VMs use local agents unless auto-update is enabled", () => {
  assert.equal(releaseStrategy(false, false, false), "target");
  assert.equal(releaseStrategy(false, false, true), "target");
  assert.equal(releaseStrategy(false, true, false), "baked");
  assert.equal(releaseStrategy(false, true, true), "target");
  assert.equal(releaseStrategy(true, false, false), "image");
  assert.equal(releaseStrategy(true, true, false), "image");
  assert.equal(releaseStrategy(true, false, true), "target");
});

test("selects the existing job-end protocol for each runtime", () => {
  assert.equal(completionSignal("alpha", false), "marker");
  assert.equal(completionSignal("alpha", true), "post-event");
  assert.equal(completionSignal("bravo", false), "stop");
  assert.equal(completionSignal("bravo", true), "stop");
  assert.equal(completionSignal("windows", false), "query-user");
  assert.equal(completionSignal("alpha", true, false), "post-event");
  assert.equal(completionSignal("bravo", false, false), "marker");
  assert.equal(completionSignal("bravo", true, false), "marker");
});

const vm = {
  kind: "alpha", custom: false, enterprise: false, owner: "org", attempt: "2",
  ctx: { ...getGithubRunContext(), repo: "repo", runId: "42", job: "build", workflow: "build.yml", workspace: "/work" },
} as const;

test("new config starts in audit mode without a Policy Store result", () => {
  const config = jobConfig(vm, "job-id", null);
  assert.equal(config.repo, "org/repo");
  assert.equal(config.correlation_id, "job-id");
  assert.equal(config.hook_run_attempt, "2");
  assert.equal(config.egress_policy, "audit");
  assert.equal("policy_name" in config, false);
  assert.equal(config.is_github_hosted, false);
});

test("agent config carries policy and uses Windows hosted mode, with no Windows persistence field", () => {
  const config = jobConfig({ ...vm, kind: "windows" }, "job-id", {
    policyName: "default", allowedEndpoints: "example.org:443", deniedEndpoints: "", egressPolicy: "block",
  });
  assert.equal(config.egress_policy, "block");
  assert.equal(config.policy_name, "default");
  assert.equal(config.allowed_endpoints, "example.org:443");
  assert.equal(config.is_github_hosted, true);
  assert.equal("is_persistent" in config, false);
  const bravo = jobConfig({ ...vm, kind: "bravo", custom: true }, "job-id", {
    policyName: "linux-policy", allowedEndpoints: "", deniedEndpoints: "", egressPolicy: "audit",
  });
  assert.equal(bravo.policy_name, "linux-policy");
  assert.equal(bravo.is_github_hosted, false);
  assert.equal(bravo.is_persistent, Config.agent.persistent);
});
