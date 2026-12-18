import * as fs from "fs";
import * as path from "path";

import { logInfo, logWarning, waitForCondition } from "../lib/common";
import { Config } from "../lib/config";
import { removeFileIfExists } from "../lib/files";
import { getScopedOwner } from "../lib/github-context";
import {
  fetchAgentUpdateTarget,
  logAgentAutoUpdateStatus,
  logTargetVersionFailure,
  type TargetVersion,
} from "../lib/target-version";
import { installAgent, type AgentKind } from "./install";

const linuxArch =
  process.arch === "x64"
    ? "amd64"
    : process.arch === "arm64"
      ? "arm64"
      : undefined;

export type LinuxAgentUpdate = { backupDir: string; backupPath: string };

export async function updatePreinstalledLinuxAgent(
  kind: AgentKind,
  owner: string,
  apiKey: string,
  beforeReplace?: () => void,
): Promise<LinuxAgentUpdate | null> {
  logLinuxAgentAutoUpdateStatus();
  const target = await fetchEnrolledLinuxTarget(kind, owner, apiKey);
  if (!target) return null;

  const { update } = await installLinuxAgentTarget(
    kind,
    target,
    false,
    beforeReplace,
  );
  return update;
}

export async function installLinuxAgentTarget(
  kind: AgentKind,
  target: TargetVersion,
  installServiceUnit: boolean,
  beforeReplace?: () => void,
): Promise<{ installed: boolean; update: LinuxAgentUpdate | null }> {
  let update: LinuxAgentUpdate | null = null;
  try {
    const prepareReplacement = () => {
      if (fs.existsSync(Config.linux.files.agentBinary)) {
        const backupDir = fs.mkdtempSync(
          path.join(Config.linux.root, ".agent-rollback-"),
        );
        const backupPath = path.join(backupDir, "agent.previous");
        update = { backupDir, backupPath };
        fs.copyFileSync(Config.linux.files.agentBinary, backupPath);
      }
      beforeReplace?.();
      if (beforeReplace) {
        removeFileIfExists(Config.linux.files.agentStatus);
      }
    };

    const installed = await installAgent(kind, {
      source: "target",
      asset: target.asset,
      installServiceUnit,
      beforeReplace: prepareReplacement,
    });
    if (installed) return { installed, update };
    logWarning("Agent update installation failed");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarning(`Agent update installation failed: ${message}`);
  }
  cleanupLinuxAgentUpdate(update);
  return { installed: false, update: null };
}

export async function rollbackLinuxAgentUpdate(
  update: LinuxAgentUpdate | null,
  stop: () => void | Promise<void>,
  start: () => void,
  waitForReady: () => Promise<boolean>,
): Promise<boolean> {
  if (!update) {
    return false;
  }

  try {
    await stop();
    const stagedBinary = path.join(update.backupDir, "agent.restore");
    fs.copyFileSync(update.backupPath, stagedBinary);
    fs.chmodSync(stagedBinary, 0o755);
    fs.renameSync(stagedBinary, Config.linux.files.agentBinary);
    removeFileIfExists(Config.linux.files.agentStatus);
  } catch {
    logWarning(
      `Could not restore the previous agent binary; backup retained at ${update.backupPath}`,
    );
    start();
    return false;
  }

  start();
  if (await waitForReady()) {
    cleanupLinuxAgentUpdate(update);
    logInfo("Previous agent restored and initialized successfully");
    return true;
  }

  logWarning(
    `Previous agent did not initialize after rollback; backup retained at ${update.backupPath}`,
  );
  return false;
}

export function cleanupLinuxAgentUpdate(update: LinuxAgentUpdate | null): void {
  if (!update) return;
  try {
    fs.rmSync(update.backupDir, { recursive: true, force: true });
  } catch {
    logWarning(`Could not clean up agent backup directory: ${update.backupDir}`);
  }
}

export function linuxAgentAutoUpdateEnabled(): boolean {
  return Config.agent.autoUpdate && linuxArch !== undefined;
}

export async function waitForLinuxAgentReady(maxAttempts: number, intervalMs: number): Promise<boolean> {
  const { matched } = await waitForCondition(() => {
    try {
      return fs.readFileSync(Config.linux.files.agentStatus, "utf8").trim() === "Initialized";
    } catch {
      return false;
    }
  }, maxAttempts, intervalMs);
  return matched;
}

export function logLinuxAgentAutoUpdateStatus(): void {
  logAgentAutoUpdateStatus(linuxArch !== undefined);
}

export async function fetchEnrolledLinuxTarget(
  kind: AgentKind,
  owner: string,
  apiKey: string,
): Promise<TargetVersion | null> {
  if (!Config.agent.autoUpdate) return null;

  if (!apiKey) {
    logWarning("Agent update key is missing; keeping the existing installation");
    return null;
  }

  if (!linuxArch) {
    logWarning("Agent updates are unsupported on this Linux architecture");
    return null;
  }

  let scopedOwner: string;
  try {
    scopedOwner = getScopedOwner(
      owner,
      Config.agent.customer,
      Config.agent.serverName,
    );
  } catch (error) {
    logTargetVersionFailure(error);
    return null;
  }

  return fetchAgentUpdateTarget({
    owner: scopedOwner,
    os: "linux",
    arch: linuxArch,
    variant: kind === "bravo" ? "bravo" : "alpha",
    apiKey,
  });
}
