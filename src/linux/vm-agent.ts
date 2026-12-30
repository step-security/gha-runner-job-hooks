import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { requireEchoCommand, waitForCondition } from "../lib/common";
import { Config } from "../lib/config";
import { command } from "../vm/commands";
import type { VmJobContext } from "../vm/context";

type LinuxAgentPaths = Pick<VmJobContext, "root" | "files" | "pidFile">;

export function verifyLegacyLinuxConfig(vm: LinuxAgentPaths): void {
  if (!fs.existsSync("/run/systemd/system")) throw new Error("No legacy Linux service to verify");
  const service = legacyService();
  if (service.executable !== vm.files.agentBinary || service.workingDirectory !== vm.root) {
    throw new Error("Cannot verify the legacy Linux service and its config");
  }
}

export async function prepareLinuxInstall(vm: LinuxAgentPaths): Promise<void> {
  // Migration only: v2 does not use a service to run either Linux agent.
  if (fs.existsSync("/run/systemd/system")) await stopLegacyAgent(vm);
  if (isAgentProcess(vm, readPid(vm))) {
    throw new Error("A previous Linux agent is still running");
  }
}

export async function startLinux(vm: LinuxAgentPaths, tag: string): Promise<void> {
  if (!("agentStdout" in vm.files)) throw new Error("Expected Linux agent paths");
  const fd = fs.openSync(vm.files.agentStdout, "ax", 0o600);
  try {
    const { STEP_API_KEY: _key, ...env } = process.env;
    const child = spawn(vm.files.agentBinary, [], {
      cwd: vm.root, argv0: tag, detached: true, env, stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    try {
      if (!child.pid) throw new Error("Linux agent did not report a process ID");
      recordPid(vm, child.pid);
    } catch (error) {
      child.kill("SIGTERM");
      throw error;
    } finally {
      child.unref();
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function linuxRunning(vm: LinuxAgentPaths, tag: string): boolean {
  return isAgentProcess(vm, readPid(vm), tag);
}

export async function stopLinux(vm: LinuxAgentPaths, tag: string): Promise<void> {
  const pid = readPid(vm);
  if (!pid || !isAgentProcess(vm, pid, tag)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const stopped = await waitForCondition(() => !isAgentProcess(vm, pid, tag), 45);
  if (!stopped.matched) throw new Error("Linux agent still running after graceful shutdown timeout");
}

export function signalLinuxJobEnd(vm: LinuxAgentPaths, fileSignal: boolean): void {
  if (fileSignal) fs.writeFileSync(vm.files.postEvent, '{"event":"post"}\n', { mode: 0o600 });
  else command(requireEchoCommand(), ["step_policy_jobend"]);
}

async function stopLegacyAgent(vm: LinuxAgentPaths): Promise<void> {
  const { active, executable, pid } = legacyService();
  if (!active) return;
  if (executable !== vm.files.agentBinary || !pid) throw new Error("Cannot verify the active legacy agent service");

  const previousPid = readPid(vm);
  if (previousPid !== pid && isAgentProcess(vm, previousPid)) {
    throw new Error("A previous Linux agent is still running");
  }
  // Remember MainPID before stop: systemd can clear it while the process lives.
  recordPid(vm, pid);
  command("systemctl", ["stop", Config.linux.serviceName]);
  const stopped = await waitForCondition(() => !legacyService().active && !isAgentProcess(vm, pid), 5);
  if (!stopped.matched) throw new Error("Legacy agent service stopped but an agent process may still be running");
}

function legacyService() {
  // systemctl show reports LoadState=not-found and ActiveState=inactive
  // for a missing unit. list-unit-files exits 1 in that expected case.
  const result = command("systemctl", ["show", "--property=LoadState,ActiveState,ExecStart,MainPID,WorkingDirectory", Config.linux.serviceName]);
  const loadState = /^LoadState=([\w-]+)$/m.exec(result)?.[1];
  const activeState = /^ActiveState=(\w+)$/m.exec(result)?.[1];
  if (!loadState || !activeState) throw new Error("Could not verify Alpha service state");
  return {
    active: activeState !== "inactive" && activeState !== "failed",
    executable: /^ExecStart=\{\s*path=(.*?)\s+;/m.exec(result)?.[1],
    workingDirectory: /^WorkingDirectory=(.*)$/m.exec(result)?.[1],
    pid: Number(/^MainPID=(\d+)$/m.exec(result)?.[1]) || undefined,
  };
}

function readPid(vm: LinuxAgentPaths): number | undefined {
  const file = fs.lstatSync(vm.pidFile, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.uid !== process.geteuid?.() || (file.mode & 0o077)) {
    throw new Error("Invalid agent PID file permissions");
  }
  const pid = Number(fs.readFileSync(vm.pidFile, "utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid agent PID");
  return pid;
}

function recordPid(vm: LinuxAgentPaths, pid: number): void {
  if (readPid(vm) === pid) return;
  fs.rmSync(vm.pidFile, { force: true });
  fs.writeFileSync(vm.pidFile, `${pid}\n`, { flag: "wx", mode: 0o600 });
}

function isAgentProcess(vm: LinuxAgentPaths, pid?: number, tag?: string): boolean {
  if (!pid) return false;
  try {
    const executable = fs.readlinkSync(`/proc/${pid}/exe`);
    if (executable !== vm.files.agentBinary && executable !== `${vm.files.agentBinary} (deleted)`) return false;
    return !tag || fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0", 1)[0] === tag;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}
