import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Config } from "../lib/config";
import { linuxRunning, prepareLinuxInstall, startLinux, stopLinux } from "./vm-agent";

const commands = require("../vm/commands") as typeof import("../vm/commands");
const common = require("../lib/common") as typeof import("../lib/common");
const cp = require("node:child_process") as typeof import("node:child_process");
const fs = require("node:fs") as typeof import("node:fs");
const rootPath = "/opt/step-security/agent";
const binary = `${rootPath}/agent`;
const agentPid = 1234;

for (const kind of ["alpha", "bravo"] as const) {
  test(`launches and stops ${kind} directly without a service`, async (t) => {
    const vm = settings(t, kind);
    const tag = `vm-job-${kind}`;
    let running = false;
    t.mock.method(commands, "command", () => assert.fail("No system command should run"));
    t.mock.method(fs, "existsSync", () => false);
    t.mock.method(cp, "spawn", (exe: string, args: string[], options: cpOptions) => {
      assert.equal(exe, binary);
      assert.deepEqual(args, []);
      assert.equal(options.argv0, tag);
      assert.equal(options.cwd, vm.root);
      assert.equal(options.detached, true);
      const child = Object.assign(new EventEmitter(), { pid: agentPid, unref() {} });
      running = true;
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    const readFile = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path: string, encoding: BufferEncoding) =>
      path === `/proc/${agentPid}/cmdline` ? `${tag}\0` : readFile(path, encoding));
    fakeProc(t, () => running);
    t.mock.method(process, "kill", (pid: number, signal: string) => {
      assert.equal(pid, agentPid);
      assert.equal(signal, "SIGTERM");
      running = false;
      return true;
    });

    await prepareLinuxInstall(vm);
    await startLinux(vm, tag);
    assert.equal(fs.readFileSync(vm.pidFile, "utf8").trim(), String(agentPid));
    assert.equal(linuxRunning(vm, tag), true);
    await stopLinux(vm, tag);
    assert.equal(linuxRunning(vm, tag), false);
  });
}

test("stops a compatible legacy agent.service at the configured root", async (t) => {
  const { vm, changes } = fakeService(t, { running: true, executable: binary });
  await prepareLinuxInstall(vm);
  assert.deepEqual(changes, [["stop", "agent.service"]]);
});

test("does not stop an unexpected legacy service", async (t) => {
  const { vm, changes } = fakeService(t, { running: true, executable: "/usr/bin/other-agent" });
  await assert.rejects(prepareLinuxInstall(vm), /Cannot verify the active legacy agent service/);
  assert.deepEqual(changes, []);
});

test("does not try to stop a missing legacy unit", async (t) => {
  const { vm, changes } = fakeService(t, { running: false });
  await prepareLinuxInstall(vm);
  assert.deepEqual(changes, []);
});

test("retains the PID when the old service is inactive but its process did not exit", async (t) => {
  const { vm, changes } = fakeService(t, { running: true, executable: binary, lingering: true });
  await assert.rejects(prepareLinuxInstall(vm), /process may still be running/);
  assert.equal(fs.readFileSync(vm.pidFile, "utf8").trim(), String(agentPid));
  await assert.rejects(prepareLinuxInstall(vm), /previous Linux agent is still running/);
  assert.deepEqual(changes, [["stop", "agent.service"]]);
});

type cpOptions = import("node:child_process").SpawnOptions;

function settings(t: TestContext, kind: "alpha" | "bravo") {
  const root = fs.mkdtempSync(join(tmpdir(), "vm-v2-linux-test-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return {
    kind, root: rootPath, pidFile: join(root, "agent.pid"),
    files: { ...Config.linux.files, agentBinary: binary, agentStdout: `${root}/agent.stdout` },
  } as const;
}

function fakeProc(t: TestContext, running: () => boolean) {
  t.mock.method(fs, "readlinkSync", (path: string) => {
    assert.equal(path, `/proc/${agentPid}/exe`);
    if (running()) return binary;
    throw Object.assign(new Error("Agent exited"), { code: "ENOENT" });
  });
}

function fakeService(t: TestContext, initial: { running: boolean; executable?: string; lingering?: boolean }) {
  const vm = settings(t, "alpha");
  let { running } = initial;
  const changes: string[][] = [];
  t.mock.method(fs, "existsSync", (path: string) => path === "/run/systemd/system");
  t.mock.method(common, "waitForCondition", async (predicate: () => boolean) => ({ matched: predicate() }));
  fakeProc(t, () => running || initial.lingering === true);
  t.mock.method(commands, "command", (exe: string, args: string[]) => {
    assert.equal(exe, "systemctl");
    assert.equal(args[args.length - 1], "agent.service");
    if (args[0] === "show") {
      return `LoadState=${initial.executable ? "loaded" : "not-found"}\n` +
        `ActiveState=${running ? "active" : "inactive"}\nMainPID=${running ? agentPid : 0}\n` +
        (initial.executable ? `ExecStart={ path=${initial.executable} ; }\n` : "");
    }
    changes.push(args);
    running = args[0] === "start";
    return "";
  });
  return { vm, changes };
}
