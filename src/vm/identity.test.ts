import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Config } from "../lib/config";
import { resolveVmRunnerSettings } from "./identity";

const fs = require("node:fs") as typeof import("node:fs");
const context = require("./context") as typeof import("./context");
const github = require("../lib/github-context") as typeof import("../lib/github-context");
const files = require("../lib/files") as typeof import("../lib/files");
const artifacts = require("./artifacts") as typeof import("./artifacts");
const linux = require("../linux/vm-agent") as typeof import("../linux/vm-agent");
const windows = require("../windows/vm-agent") as typeof import("../windows/vm-agent");
const root = "/home/agent";
const vm = { root, config: `${root}/agent.json`, identityFile: `${root}/.step-vm-identity.json`, state: `${root}/.step-vm-runtime` };
const legacy = { customer: "legacy-org", api_key: "legacy-key", server_name: "legacy-server", correlation_id: "old-job", is_persistent: true };
const identity = { customer: "legacy-org", apiKey: "legacy-key", serverName: "legacy-server" };

test("adopts legacy Linux settings once and uses them after the legacy file is removed", (t) => {
  const { entries, verify } = fixture(t);
  assert.deepEqual(resolveVmRunnerSettings(true), { ...identity, persistent: true });
  assert.deepEqual(entries.get(vm.identityFile), {
    customer: "legacy-org", api_key: "legacy-key", server_name: "legacy-server", is_persistent: true,
  });
  entries.delete(vm.config);
  assert.deepEqual(resolveVmRunnerSettings(false), { ...identity, persistent: true });
  assert.deepEqual(resolveVmRunnerSettings(true), { ...identity, persistent: true });
  assert.equal(verify.mock.callCount(), 1);
});

test("explicit false takes precedence over inherited true", (t) => {
  fixture(t, { apiKey: "runner-key", persistent: false });
  assert.deepEqual(resolveVmRunnerSettings(true), { ...identity, apiKey: "runner-key", persistent: false });
  assert.equal(resolveVmRunnerSettings(false).persistent, false);
});

test("imports a legacy persistence setting even when runner credentials are complete", (t) => {
  const { entries } = fixture(t, identity);
  entries.set(vm.config, { ...legacy, is_persistent: false });
  assert.equal(resolveVmRunnerSettings(true).persistent, false);
  assert.deepEqual(entries.get(vm.identityFile), {
    customer: "legacy-org", api_key: "legacy-key", server_name: "legacy-server", is_persistent: false,
  });
});

test("keeps persistence unset if the legacy config doesn't specify it", (t) => {
  const { entries } = fixture(t);
  const { is_persistent: _legacyPersistence, ...withoutPersistence } = legacy;
  entries.set(vm.config, withoutPersistence);
  assert.equal(resolveVmRunnerSettings(true).persistent, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(entries.get(vm.identityFile), "is_persistent"), false);
});

test("post and leftover v2 runtimes never import per-job credentials", (t) => {
  const { entries, verify } = fixture(t);
  assert.equal(resolveVmRunnerSettings(false).apiKey, "");
  entries.set(vm.state, {});
  assert.equal(resolveVmRunnerSettings(true).apiKey, "");
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(entries.has(vm.identityFile), false);
});

test("a config from an unverified legacy service is not saved", (t) => {
  const { entries } = fixture(t, {}, () => { throw new Error("unverified service"); });
  assert.throws(() => resolveVmRunnerSettings(true), /unverified service/);
  assert.equal(entries.has(vm.identityFile), false);
});

function fixture(t: TestContext, env: Partial<import("./context").VmRunnerSettings> = {}, verifyImpl = () => {}) {
  const { customer, apiKey, serverName, persistent } = Config.agent;
  Object.assign(Config.agent, { customer: "", apiKey: "", serverName: "", persistent: undefined, ...env });
  t.after(() => Object.assign(Config.agent, { customer, apiKey, serverName, persistent }));
  t.mock.method(github, "isGHES", () => true);
  t.mock.method(context, "getVmPaths", () => vm);
  const verify = process.platform === "win32"
    ? t.mock.method(windows, "verifyLegacyWindowsConfig", verifyImpl)
    : t.mock.method(linux, "verifyLegacyLinuxConfig", verifyImpl);
  const entries = new Map<string, object>([[vm.config, legacy]]);
  t.mock.method(fs, "lstatSync", (file: string) => {
    const isFile = entries.has(file);
    if (!isFile && ![root, "/home", "/"].includes(file)) return undefined;
    return { isFile: () => isFile, isDirectory: () => !isFile, nlink: 1, uid: 0, mode: isFile ? 0o600 : 0o755 };
  });
  t.mock.method(files, "readJsonFile", (file: string) => entries.get(file));
  t.mock.method(artifacts, "writeJobFile", (file: string, value: object) => entries.set(file, value));
  return { entries, verify };
}
