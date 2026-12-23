import assert from "node:assert/strict";
import { test } from "node:test";
import type { VmJobContext } from "./context";
import { openRoot } from "./artifacts";

const fs = require("node:fs") as typeof import("node:fs");
const linuxProcess = process as typeof process & { geteuid: () => number };
const windows = require("../windows/v2") as typeof import("../windows/v2");
const linuxRoot = { kind: "alpha", root: "/opt/step-security/agent" } as VmJobContext;

function info(uid = 0, mode = 0o755, link = false) {
  return { uid, mode, isDirectory: () => !link, isSymbolicLink: () => link };
}

test("Linux creates a missing custom root under protected ancestors", (t) => {
  t.mock.method(linuxProcess, "geteuid", () => 0);
  const paths: string[] = [];
  let created = false;
  t.mock.method(fs, "lstatSync", (file: string) => {
    paths.push(file);
    return file !== linuxRoot.root ? info() : created ? info(0, 0o700) : undefined;
  });
  t.mock.method(fs, "mkdirSync", (file: string, options: { mode: number }) => {
    assert.equal(file, linuxRoot.root);
    assert.equal(options.mode, 0o700);
    created = true;
  });

  assert.equal(openRoot(linuxRoot, false), false);
  assert.equal(created, false);
  paths.length = 0;
  assert.equal(openRoot(linuxRoot, true), true);
  assert.deepEqual(paths, ["/", "/opt", "/opt/step-security", linuxRoot.root, linuxRoot.root]);
});

for (const [reason, unsafe] of [
  ["runner-owned", info(1001)], ["group-writable", info(0, 0o775)], ["symlinked", info(0, 0o755, true)],
] as const) {
  test(`Linux refuses a ${reason} ancestor before creating the custom root`, (t) => {
    t.mock.method(linuxProcess, "geteuid", () => 0);
    t.mock.method(fs, "lstatSync", (file: string) => file === "/opt/step-security" ? unsafe : info());
    const mkdir = t.mock.method(fs, "mkdirSync", () => assert.fail("Must not create agent root"));
    assert.throws(() => openRoot(linuxRoot, true), /root-owned directories/);
    assert.equal(mkdir.mock.callCount(), 0);
  });
}

test("Windows protects the configured install root and the released agent's runtime root", (t) => {
  const root = "D:\\StepSecurity\\Agent";
  const protect = t.mock.method(windows, "protectWindowsRoot", () => true);
  assert.equal(openRoot({ kind: "windows", root } as VmJobContext, true), true);
  assert.deepEqual(protect.mock.calls.map(({ arguments: args }) => args), [[root, true], ["C:\\agent", true]]);
});

test("Windows protects the default root once, case-insensitively", (t) => {
  const protect = t.mock.method(windows, "protectWindowsRoot", () => true);
  assert.equal(openRoot({ kind: "windows", root: "c:\\AGENT" } as VmJobContext, false), true);
  assert.deepEqual(protect.mock.calls.map(({ arguments: args }) => args), [["c:\\AGENT", false]]);
});
