import * as fs from "fs";
import * as path from "path";

import {
  logInfo,
  logWarning,
  runCommand,
  waitForCondition,
  waitForFile,
} from "../lib/common";
import { Config } from "../lib/config";
import { downloadVerifiedArchive, type ReleaseAsset } from "../lib/agent-release";
import { removeFileIfExists } from "../lib/files";
import {
  fetchAgentUpdateTarget,
  logAgentAutoUpdateStatus,
} from "../lib/target-version";
import { resolveWindowsScopedOwner } from "./scope";
import { startAgentService, stopAgentService } from "./service";

const SERVICE_STOP_TIMEOUT_SECONDS = 15;
const AGENT_READY_TIMEOUT_SECONDS = 60;
const SYSTEM_TAR = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
type ActivationResult = "updated" | "not-updated" | "rollback-failed";

export async function updateWindowsAgentBeforeJob(
  owner: string,
  apiKey: string,
  readiness: "agent-status" | "service-running",
  confirmJobReady?: () => Promise<boolean>,
): Promise<boolean> {
  logAgentAutoUpdateStatus(process.arch === "x64");
  if (!Config.agent.autoUpdate) {
    return false;
  }
  if (process.arch !== "x64") {
    logWarning("Agent updates are supported only on Windows x64");
    return false;
  }
  if (!apiKey) {
    logWarning("Agent update key is missing; keeping the existing installation");
    return false;
  }

  const scopedOwner = resolveWindowsScopedOwner(owner);
  if (scopedOwner === null) {
    return false;
  }

  const target = await fetchAgentUpdateTarget({
    owner: scopedOwner,
    os: "windows",
    arch: "amd64",
    variant: "default",
    apiKey,
  });
  if (!target) {
    return false;
  }

  let stagingDir = "";
  let backup = "";
  let keepStaging = false;
  try {
    stagingDir = fs.mkdtempSync(path.join(Config.windows.root, "update-"));
    const candidate = await prepareWindowsCandidate(target.asset, stagingDir);
    if (!candidate) {
      return false;
    }

    backup = path.join(stagingDir, "agent.exe.previous");
    const activation = await activateWindowsCandidate(
      candidate,
      backup,
      readiness,
      confirmJobReady,
    );
    if (activation === "rollback-failed") {
      keepStaging = true;
      logWarning(
        `Rollback was incomplete; previous binary retained at ${backup}`,
      );
    }
    return activation === "updated";
  } catch {
    logWarning("Agent update failed; keeping the existing installation");
    if (backup && fs.existsSync(backup)) {
      keepStaging = true;
      logWarning(`Previous binary retained at ${backup}`);
    }
    return false;
  } finally {
    if (stagingDir && !keepStaging) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        logWarning(`Could not clean up agent staging directory: ${stagingDir}`);
      }
    }
  }
}

export function windowsAgentAutoUpdateEnabled(): boolean {
  return Config.agent.autoUpdate && process.arch === "x64";
}

async function prepareWindowsCandidate(
  asset: ReleaseAsset,
  stagingDir: string,
): Promise<string | null> {
  const archive = path.join(stagingDir, asset.asset_name);
  if (!(await downloadVerifiedArchive(asset, archive))) {
    return null;
  }

  const extraction = runCommand(SYSTEM_TAR, ["-xzf", archive, "-C", stagingDir], {
    silent: true,
  });
  if (extraction.status !== 0) {
    logWarning(
      "Agent archive extraction failed; keeping the existing installation",
    );
    return null;
  }

  const candidate = path.join(stagingDir, "agent.exe");
  if (!fs.existsSync(candidate)) {
    logWarning(
      "Agent archive did not contain agent.exe; keeping the existing installation",
    );
    return null;
  }
  return candidate;
}

async function activateWindowsCandidate(
  candidate: string,
  backup: string,
  readiness: "agent-status" | "service-running",
  confirmJobReady?: () => Promise<boolean>,
): Promise<ActivationResult> {
  const installedBinary = Config.windows.files.agentBinary;
  if (!fs.existsSync(installedBinary)) {
    logWarning("Installed agent binary is missing; skipping update");
    return "not-updated";
  }
  if (fs.readFileSync(candidate).equals(fs.readFileSync(installedBinary))) {
    logInfo("Selected Windows agent target is already installed");
    return "not-updated";
  }

  fs.copyFileSync(installedBinary, backup);
  stopAgentService();
  if (!(await waitForAgentServiceStopped())) {
    logWarning("Agent service did not stop; skipping agent replacement");
    startAgentService();
    return "not-updated";
  }

  removeFileIfExists(Config.windows.files.agentStatus);
  let candidateReady = false;
  try {
    fs.copyFileSync(candidate, installedBinary);
    candidateReady = await startAndWaitForWindowsAgent(readiness);
    if (candidateReady && confirmJobReady) {
      candidateReady = await confirmJobReady();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarning(`Updated Windows agent could not be copied or started: ${message}`);
  }

  if (candidateReady) {
    logInfo("Updated Windows agent initialized successfully");
    return "updated";
  }

  logWarning(
    "Updated Windows agent did not become ready; restoring the previous binary",
  );
  const restored = await restoreWindowsAgent(
    backup,
    installedBinary,
    readiness,
  );
  return restored ? "not-updated" : "rollback-failed";
}

async function restoreWindowsAgent(
  backup: string,
  installedBinary: string,
  readiness: "agent-status" | "service-running",
): Promise<boolean> {
  stopAgentService();
  if (!(await waitForAgentServiceStopped())) {
    logWarning("Agent service did not stop for rollback");
    startAgentService();
    return false;
  }

  try {
    fs.copyFileSync(backup, installedBinary);
  } catch {
    logWarning("Previous Windows agent could not be restored");
    startAgentService();
    return false;
  }
  removeFileIfExists(Config.windows.files.agentStatus);
  if (await startAndWaitForWindowsAgent(readiness)) {
    logInfo("Previous Windows agent restored and initialized");
    return true;
  }
  logWarning("Previous Windows agent did not initialize after rollback");
  return false;
}

async function waitForAgentServiceStopped(): Promise<boolean> {
  const result = await waitForCondition(() => {
    const query = runCommand(
      "sc.exe",
      ["query", Config.windows.serviceName],
      { captureOutput: true },
    );
    return typeof query.stdout === "string" && /\bSTOPPED\b/.test(query.stdout);
  }, SERVICE_STOP_TIMEOUT_SECONDS, 1000);
  return result.matched;
}

async function waitForWindowsAgentReady(
  readiness: "agent-status" | "service-running",
): Promise<boolean> {
  if (readiness === "agent-status") {
    return waitForFile(
      Config.windows.files.agentStatus,
      AGENT_READY_TIMEOUT_SECONDS,
      1000,
    );
  }

  let consecutiveRunningChecks = 0;
  const result = await waitForCondition(() => {
    const query = runCommand(
      "sc.exe",
      ["query", Config.windows.serviceName],
      { captureOutput: true },
    );
    if (typeof query.stdout === "string" && /\bRUNNING\b/.test(query.stdout)) {
      consecutiveRunningChecks += 1;
    } else {
      consecutiveRunningChecks = 0;
    }
    return consecutiveRunningChecks >= 2;
  }, AGENT_READY_TIMEOUT_SECONDS, 1000);
  return result.matched;
}

async function startAndWaitForWindowsAgent(
  readiness: "agent-status" | "service-running",
): Promise<boolean> {
  startAgentService();
  return waitForWindowsAgentReady(readiness);
}
