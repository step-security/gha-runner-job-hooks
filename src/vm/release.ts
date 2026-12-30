import * as fs from "node:fs";
import * as path from "node:path";
import { checksumMatches, downloadVerifiedArchive } from "../lib/agent-release";
import { logInfo, logWarning } from "../lib/common";
import { Config } from "../lib/config";
import { fetchTargetVersion } from "../lib/target-version";
import type { Kind, VmJobContext } from "./context";
import { command } from "./commands";
import { prepareLinuxInstall } from "../linux/vm-agent";
import { checkWindowsInstall } from "../windows/vm-agent";

export type Candidate = ({ dir: string; binary: string } &
  ({ source: "target"; tag: string } | { source: "archive" | "image" })) | null;

export async function prepareRelease(vm: VmJobContext): Promise<Candidate> {
  const strategy = releaseStrategy(vm.custom, Config.agent.baked, Config.agent.autoUpdate);
  if (strategy === "image") return preparedImage(vm);
  if (strategy === "baked") {
    if (fs.lstatSync(vm.files.agentBinary, { throwIfNoEntry: false })?.isFile()) return null;
    return extract(vm, bakedArchive(vm));
  }
  if (Config.agent.autoUpdate) logInfo("event=agent_auto_update_status enabled=true");
  try {
    return await downloadTarget(vm);
  } catch (error) {
    if (!vm.custom && !Config.agent.baked) throw error;
    logWarning(`Policy-selected agent could not be prepared; trying the baked agent: ${error}`);
    return fallbackRelease(vm);
  }
}

export async function installRelease(vm: VmJobContext, candidate: Candidate): Promise<void> {
  if (vm.kind === "windows") checkWindowsInstall(vm);
  else await prepareLinuxInstall(vm);
  if (!candidate) return;

  try {
    if (candidate.source === "target") {
      if (vm.custom) preserveImageBinary(vm, candidate.dir);
      if (Config.agent.autoUpdate) logInfo(`event=agent_auto_update_install tag=${candidate.tag}`);
    }
    fs.renameSync(candidate.binary, vm.files.agentBinary);
  } catch (error) {
    if (candidate.source !== "target" || (!vm.custom && !Config.agent.baked)) throw error;
    logWarning("Policy-selected agent could not be activated; trying the baked agent");
    const fallback = fallbackRelease(vm);
    try {
      if (fallback) fs.renameSync(fallback.binary, vm.files.agentBinary);
    } finally {
      discardCandidate(fallback);
    }
  }
}

export function discardCandidate(candidate: Candidate): void {
  if (!candidate) return;
  try {
    fs.rmSync(candidate.dir, { recursive: true, force: true });
  } catch {
    logWarning("Unable to remove staged agent release");
  }
}

export function releaseStrategy(custom: boolean, baked: boolean, autoUpdate: boolean) {
  if (autoUpdate) return "target";
  return custom ? "image" : baked ? "baked" : "target";
}

export function releaseAssetMatches(name: string, kind: Kind, arch: string): boolean {
  const prefix = kind === "windows" ? "harden-runner-agent-windows" :
    kind === "bravo" ? "harden-runner-bravo" : "harden-runner";
  return path.basename(name) === name && name.startsWith(`${prefix}_`) &&
    name.endsWith(`_${kind === "windows" ? "windows" : "linux"}_${arch}.tar.gz`);
}

function fallbackRelease(vm: VmJobContext): Candidate {
  if (vm.custom) return preparedImage(vm);
  if (Config.agent.baked) {
    const archive = bakedArchive(vm);
    const sidecar = `${archive}.sha256`;
    if (!fs.lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("Baked agent fallback requires a .sha256 sidecar");
    }
    const digest = fs.readFileSync(sidecar, "utf8").trim();
    if (!/^[a-f0-9]{64}$/i.test(digest) || !checksumMatches(archive, `sha256:${digest}`)) {
      throw new Error("Baked agent fallback checksum verification failed");
    }
    return extract(vm, archive);
  }
  throw new Error("No baked agent fallback is configured");
}

function preparedImage(vm: VmJobContext): Candidate {
  const saved = imageBackupPath(vm);
  const info = fs.lstatSync(saved, { throwIfNoEntry: false });
  if (!info) {
    requireImageBinary(vm.files.agentBinary);
    return null;
  }
  if (!info.isFile()) throw new Error("Invalid saved custom VM baked executable");

  const dir = fs.mkdtempSync(path.join(vm.root, ".agent-stage-"));
  try {
    const binary = path.join(dir, path.basename(vm.files.agentBinary));
    fs.copyFileSync(saved, binary, fs.constants.COPYFILE_EXCL);
    return { dir, binary, source: "image" };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function preserveImageBinary(vm: VmJobContext, stagingDir: string): void {
  const saved = imageBackupPath(vm);
  const info = fs.lstatSync(saved, { throwIfNoEntry: false });
  if (info?.isFile()) return;
  if (info) throw new Error("Invalid saved custom VM baked executable");
  requireImageBinary(vm.files.agentBinary);
  const stagedCopy = path.join(stagingDir, ".baked-copy");
  fs.copyFileSync(vm.files.agentBinary, stagedCopy, fs.constants.COPYFILE_EXCL);
  fs.renameSync(stagedCopy, saved);
}

function imageBackupPath(vm: VmJobContext): string {
  return path.join(vm.root, ".step-vm-baked-agent");
}

function requireImageBinary(binary: string): void {
  if (!fs.lstatSync(binary, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Custom VM is missing its baked agent executable");
  }
}

function bakedArchive(vm: VmJobContext): string {
  const matches = fs.readdirSync(vm.root).filter((name) => releaseAssetMatches(name, vm.kind, vm.arch));
  if (matches.length !== 1) throw new Error("Expected exactly one compatible baked agent archive");
  const archive = path.join(vm.root, matches[0]);
  if (!fs.lstatSync(archive).isFile()) throw new Error("Baked agent archive must be a regular file");
  return archive;
}

async function downloadTarget(vm: VmJobContext): Promise<Candidate> {
  const { tag, asset } = await fetchTargetVersion({
    owner: vm.owner, apiKey: vm.settings.apiKey, arch: vm.arch,
    os: vm.kind === "windows" ? "windows" : "linux",
    variant: vm.kind === "windows" ? "default" : vm.kind,
  });
  logInfo(`event=agent_release_prepare source=policy_target tag=${tag}`);
  const dir = fs.mkdtempSync(path.join(vm.root, ".download-"));
  try {
    const archive = path.join(dir, "agent.tar.gz");
    await downloadVerifiedArchive(asset, archive);
    return extract(vm, archive, tag);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function extract(vm: VmJobContext, archive: string, targetTag?: string): Candidate {
  const dir = fs.mkdtempSync(path.join(vm.root, ".agent-stage-"));
  try {
    const windows = vm.kind === "windows";
    const tarOptions = windows ? [] : ["--no-same-owner", "--no-same-permissions"];
    command(windows ? "tar.exe" : "tar", [...tarOptions, "-xzf", archive, "-C", dir]);
    const binary = path.join(dir, path.basename(vm.files.agentBinary));
    if (!fs.lstatSync(binary, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("The agent archive does not contain the expected executable");
    }
    if (!windows) fs.chmodSync(binary, 0o755);
    return targetTag ? { dir, binary, source: "target", tag: targetTag } : { dir, binary, source: "archive" };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
