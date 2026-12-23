import assert from "node:assert/strict";
import { test } from "node:test";
import type { VmJobContext } from "./context";
import { openRoot } from "./artifacts";

const fs = require("node:fs") as typeof import("node:fs");
const linuxProcess = process as typeof process & { geteuid: () => number };
const linuxRoot = { kind: "alpha", root: "/opt/step-security/agent" } as VmJobContext;

function directory() {
  return { isDirectory: () => true };
}

test("Linux does not inspect or modify a provisioned root's permissions", (t) => {
  t.mock.method(linuxProcess, "geteuid", () => 0);
  const stat = t.mock.method(fs, "lstatSync", () => ({ ...directory(), uid: 1001, mode: 0o775 }));
  const mkdir = t.mock.method(fs, "mkdirSync", () => assert.fail("Unexpected directory creation"));
  assert.equal(openRoot(linuxRoot, true), true);
  assert.deepEqual(stat.mock.calls.map(({ arguments: args }) => args[0]), [linuxRoot.root]);
  assert.equal(mkdir.mock.callCount(), 0);
});

test("Linux creates a missing root only in pre and keeps the private creation mode", (t) => {
  t.mock.method(linuxProcess, "geteuid", () => 0);
  t.mock.method(fs, "lstatSync", () => undefined);
  const mkdir = t.mock.method(fs, "mkdirSync", () => {});
  assert.equal(openRoot(linuxRoot, false), false);
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(openRoot(linuxRoot, true), true);
  assert.deepEqual(mkdir.mock.calls[0].arguments, [linuxRoot.root, { mode: 0o700 }]);
});

test("openRoot rejects a path that is not a directory", (t) => {
  t.mock.method(linuxProcess, "geteuid", () => 0);
  t.mock.method(fs, "lstatSync", () => ({ isDirectory: () => false }));
  assert.throws(() => openRoot(linuxRoot, true), /Agent root must be a directory/);
});

test("Windows prepares both install and runtime directories when the root is customized", (t) => {
  const root = "D:\\StepSecurity\\Agent";
  t.mock.method(fs, "lstatSync", () => undefined);
  const mkdir = t.mock.method(fs, "mkdirSync", () => {});
  assert.equal(openRoot({ kind: "windows", root } as VmJobContext, true), true);
  assert.deepEqual(mkdir.mock.calls.map(({ arguments: args }) => args[0]), [root, "C:\\agent"]);
});

test("Windows opens the default directory once, case-insensitively", (t) => {
  const stat = t.mock.method(fs, "lstatSync", directory);
  assert.equal(openRoot({ kind: "windows", root: "c:\\AGENT" } as VmJobContext, false), true);
  assert.deepEqual(stat.mock.calls.map(({ arguments: args }) => args[0]), ["c:\\AGENT"]);
});
