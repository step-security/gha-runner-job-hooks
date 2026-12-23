import * as fs from "node:fs";
import { readJsonFile } from "../lib/files";
import type { Kind, VmJobContext } from "./context";
import { protectWindowsRoot } from "../windows/v2";

export type Runtime = { kind: Kind; custom: boolean; tag: string };

export function openRoot(vm: VmJobContext, create: boolean): boolean {
  if (vm.kind !== "windows") requireLinuxPrivileges();
  if (!fs.existsSync(vm.root)) {
    if (!create) return false;
    fs.mkdirSync(vm.root, { mode: 0o700 });
  }

  const info = fs.lstatSync(vm.root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid agent root directory");
  if (vm.kind === "windows") protectWindowsRoot();
  else if (info.uid !== 0 || (info.mode & 0o022)) {
    throw new Error("Linux agent root must be root-owned and not writable by other users");
  }
  return true;
}

export function readJobCorrelation(vm: VmJobContext): string | undefined {
  const file = fs.lstatSync(vm.config, { throwIfNoEntry: false });
  if (!file?.isFile() || !fs.existsSync(vm.state)) return;
  const job = readJsonFile(vm.config);
  // The wrapper supplies the job context. The agent config confirms that its
  // correlation ID belongs to this invocation.
  if (job?.run_id === vm.ctx.runId && job.repo === `${vm.owner}/${vm.ctx.repo}` &&
      job.hook_job === vm.ctx.job && job.hook_run_attempt === vm.attempt &&
      typeof job.correlation_id === "string" && job.correlation_id) {
    return job.correlation_id;
  }
}

export function writeJobFile(file: string, value: object): void {
  fs.writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
}

export function readRuntime(vm: VmJobContext): Runtime | undefined {
  const file = fs.lstatSync(vm.state, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.nlink !== 1 ||
      (vm.kind !== "windows" && (file.uid !== 0 || (file.mode & 0o077)))) {
    throw new Error("Invalid VM runtime record permissions");
  }

  const value = readJsonFile(vm.state);
  if (!value || !isKind(value.kind) || typeof value.custom !== "boolean" ||
      typeof value.tag !== "string" || !/^step-vm-v2-[0-9a-f-]{36}$/.test(value.tag)) {
    throw new Error("Invalid VM runtime record");
  }
  return { kind: value.kind, custom: value.custom, tag: value.tag };
}

export function cleanupArtifacts(vm: VmJobContext): void {
  for (const file of jobFiles(vm)) fs.rmSync(file, { force: true });
  // Keep the stop/retry record until all other local removal has succeeded.
  fs.rmSync(vm.state, { force: true });
}

export function readLogTail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

function jobFiles(vm: VmJobContext): string[] {
  const paths: string[] = [vm.config, vm.files.agentStatus, vm.files.agentDone, vm.files.agentLog, vm.files.postEvent];
  if ("agentStdout" in vm.files) paths.push(vm.files.agentStdout, vm.files.lockfile, vm.pidFile);
  return paths;
}

function isKind(value: unknown): value is Kind {
  return value === "windows" || value === "alpha" || value === "bravo";
}

function requireLinuxPrivileges(): void {
  const home = fs.lstatSync("/home");
  if (!home.isDirectory() || home.uid !== 0 || (home.mode & 0o022) || process.geteuid?.() !== 0) {
    throw new Error("Linux VM hooks require root and a protected /home/agent");
  }
}
