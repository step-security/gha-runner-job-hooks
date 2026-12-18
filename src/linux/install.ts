import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  logCommandFailure,
  logInfo,
  logWarning,
  runCommand,
} from "../lib/common";
import { Config } from "../lib/config";
import {
  checksumMatches,
  downloadVerifiedArchive,
  fetchReleaseAssets,
  type ReleaseAsset,
} from "../lib/agent-release";
import { startAgentService } from "./service";

// "default" is the systemd-managed agent; "bravo" runs where systemd is not
// available (CodeBuild) and is started as a detached process instead.
export type AgentKind = "default" | "bravo";

const AGENT_SERVICE_PATH = "/etc/systemd/system/agent.service";

type InstallOptions =
  | { source: "legacy" }
  | { source: "baked-fallback" }
  | {
      source: "target";
      asset: ReleaseAsset;
      installServiceUnit: boolean;
      beforeReplace?: () => void;
    };

export async function installAgent(
  kind: AgentKind,
  options: InstallOptions,
): Promise<boolean> {
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "step-agent-"));
  try {
    const tarball = await resolveAgentArchive(kind, downloadDir, options);
    if (!tarball) {
      return false;
    }

    const extract = runCommand("tar", ["-xzf", tarball, "-C", downloadDir]);
    if (extract.status !== 0) {
      logCommandFailure("Extracting agent", extract);
      return false;
    }

    const candidate = path.join(downloadDir, "agent");
    const binary = Config.linux.files.agentBinary;
    const installUnit = kind === "default" &&
      (options.source !== "target" || options.installServiceUnit);
    const unit = path.join(downloadDir, "agent.service");
    if (options.source === "legacy") {
      // Keep the legacy in-place install for symlinks and file bind mounts.
      fs.mkdirSync(Config.linux.root, { recursive: true });
      fs.copyFileSync(candidate, binary);
      fs.chmodSync(binary, 0o755);
      if (installUnit) fs.copyFileSync(unit, AGENT_SERVICE_PATH);
      return true;
    }

    // Only a fresh managed install needs a unit. Do not publish the binary
    // if that install fails, and leave existing units alone during updates.
    if (installUnit) fs.copyFileSync(unit, AGENT_SERVICE_PATH);
    if (options.source === "target" && fs.existsSync(binary) &&
        fs.readFileSync(candidate).equals(fs.readFileSync(binary))) {
      return true;
    }

    replaceAgentBinary(candidate, options.source === "target" ? options.beforeReplace : undefined);
    return true;
  } finally {
    removeStagingDir(downloadDir);
  }
}

export function startAgent(kind: AgentKind): childProcess.ChildProcess | undefined {
  if (kind === "bravo") {
    return spawnAgentDetached();
  }

  startAgentService();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function replaceAgentBinary(
  candidate: string,
  beforeReplace?: () => void,
): void {
  fs.mkdirSync(Config.linux.root, { recursive: true });
  const stagingDir = fs.mkdtempSync(
    path.join(Config.linux.root, ".agent-update-"),
  );
  const stagedBinary = path.join(stagingDir, "agent");
  try {
    fs.copyFileSync(candidate, stagedBinary);
    fs.chmodSync(stagedBinary, 0o755);
    beforeReplace?.();
    fs.renameSync(stagedBinary, Config.linux.files.agentBinary);
  } finally {
    removeStagingDir(stagingDir);
  }
}

function removeStagingDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    logWarning(`Could not clean up agent staging directory: ${dir}`);
  }
}

async function resolveAgentArchive(
  kind: AgentKind,
  downloadDir: string,
  options: InstallOptions,
): Promise<string | null> {
  if (options.source === "baked-fallback") return findVerifiedBakedTarball(kind);
  if (options.source === "legacy" && Config.agent.baked) return findBakedTarball(kind);

  const asset = options.source === "target" ? options.asset : await fetchLatestReleaseAsset(kind);
  if (!asset) {
    return null;
  }

  const tarball = path.join(downloadDir, "agent.tar.gz");
  if (!(await downloadVerifiedArchive(asset, tarball))) {
    return null;
  }
  return tarball;
}

// Find the release tar baked into the agent root under its original name,
// e.g. /home/agent/harden-runner_1.9.3_linux_amd64.tar.gz.
function findBakedTarball(kind: AgentKind, requireUnique = false): string | null {
  const matches = fs.existsSync(Config.linux.root)
    ? fs.readdirSync(Config.linux.root).filter((file) => isAgentTarball(file, kind))
    : [];
  if (requireUnique && matches.length > 1) {
    logWarning("Multiple baked agent archives match this runner; refusing to choose a fallback");
    return null;
  }
  const fileName = matches[0];
  if (!fileName) {
    logWarning(`No baked agent tar found in ${Config.linux.root}`);
    return null;
  }

  logInfo(`Using baked agent tar ${fileName}`);
  return path.join(Config.linux.root, fileName);
}

function findVerifiedBakedTarball(kind: AgentKind): string | null {
  if (!Config.agent.baked) return null;

  const tarball = findBakedTarball(kind, true);
  if (!tarball) return null;

  try {
    const digest = fs.readFileSync(`${tarball}.sha256`, "utf8").trim();
    if (/^[0-9a-f]{64}$/i.test(digest) && checksumMatches(tarball, `sha256:${digest}`)) {
      logInfo("Baked agent fallback checksum verified");
      return tarball;
    }
  } catch {
    // Missing or unreadable archives/checksums are not usable fallbacks.
  }
  logWarning("Cannot verify baked agent fallback; check the archive and its .sha256 file");
  return null;
}

// GET .../harden-runner-agent/github/linux/single/releases/latest and pick the
// asset for this agent kind and architecture.
async function fetchLatestReleaseAsset(
  kind: AgentKind,
): Promise<ReleaseAsset | null> {
  const url = `${Config.api.baseUrl}/harden-runner-agent/github/linux/single/releases/latest`;

  logInfo(`Fetching latest agent release from ${url}`);
  try {
    const assets = await fetchReleaseAssets(url);
    const asset = assets.find((candidate) =>
      isAgentTarball(candidate.asset_name, kind),
    );
    if (!asset) {
      logWarning(`No ${kind} agent asset in the latest agent release`);
      return null;
    }

    return asset;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarning(`Fetching latest agent release failed: ${message}`);
    return null;
  }
}

// Release tar name for this agent kind and architecture, e.g.
// "harden-runner-bravo_1.9.3_linux_amd64.tar.gz".
function isAgentTarball(fileName: string, kind: AgentKind): boolean {
  const name = kind === "bravo" ? "harden-runner-bravo" : "harden-runner";
  const variant = process.arch === "x64" ? "amd64" : "arm64";
  return (
    fileName.startsWith(`${name}_`) &&
    fileName.endsWith(`_linux_${variant}.tar.gz`)
  );
}

// Same as harden-runner's bravo start: detached, outliving the hook process,
// with stdout/stderr captured in agent.stdout.
function spawnAgentDetached(): childProcess.ChildProcess {
  const output = fs.openSync(Config.linux.files.agentStdout, "a");
  try {
    const child = childProcess.spawn(Config.linux.files.agentBinary, [], {
      cwd: Config.linux.root,
      detached: true,
      stdio: ["ignore", output, output],
    });
    child.on("error", (error) => logWarning(`Could not start Bravo: ${error.message}`));
    child.unref();
    return child;
  } finally {
    fs.closeSync(output);
  }
}
