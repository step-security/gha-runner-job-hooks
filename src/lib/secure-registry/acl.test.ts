import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";

import { createPrivateDir, icaclsArgs } from "./acl";

const ENV = { SystemRoot: "C:\\Windows" };
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const ICACLS = "C:\\Windows\\System32\\icacls.exe";

function tempDir(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "acl-")), "sr");
}

test("does nothing outside Windows", () => {
  const dir = tempDir();
  const calls: string[] = [];
  createPrivateDir(dir, "linux", (file) => {
    calls.push(file);
    return "";
  });
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(dir), false);
});

test("creates a new directory and restricts it before anything is written", () => {
  const dir = tempDir();
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "stale"), "x");
  const calls: Array<[string, string[]]> = [];
  createPrivateDir(
    dir,
    "win32",
    (file, args) => {
      calls.push([file, args]);
      return file === WHOAMI
        ? '"nt authority\\network service","S-1-5-20"\r\n'
        : "";
    },
    ENV,
  );
  assert.deepEqual(calls, [
    [WHOAMI, ["/user", "/fo", "csv", "/nh"]],
    [ICACLS, icaclsArgs(dir, "S-1-5-20")],
  ]);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(icaclsArgs("d", "S-1-5-20"), [
    "d",
    "/inheritance:r",
    "/grant:r",
    "*S-1-5-20:(OI)(CI)(F)",
    "*S-1-5-18:(OI)(CI)(F)",
    "*S-1-5-32-544:(OI)(CI)(F)",
  ]);
});

test("removes the directory when the current user cannot be resolved", () => {
  const dir = tempDir();
  assert.throws(() => createPrivateDir(dir, "win32", () => "not a sid", ENV));
  assert.equal(fs.existsSync(dir), false);
});

test("removes the directory when icacls fails", () => {
  const dir = tempDir();
  assert.throws(() =>
    createPrivateDir(
      dir,
      "win32",
      (file) => {
        if (file === ICACLS) {
          throw new Error("icacls failed");
        }
        return '"host\\runner","S-1-5-21-1-2-3-1001"';
      },
      ENV,
    ),
  );
  assert.equal(fs.existsSync(dir), false);
});
