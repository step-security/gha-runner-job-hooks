import * as fs from "fs";
import * as path from "path";

import { logError, logInfo, logWarning } from "../lib/common";
import {
  checksumMatches,
  downloadVerifiedArchive,
  fetchReleaseAssets,
  type ReleaseAsset,
} from "../lib/agent-release";

export type { ReleaseAsset } from "../lib/agent-release";

// e.g. "agent-gitlab-windows_v0.0.1_windows_amd64.tar.gz"
const AGENT_ASSET_PREFIX = "agent-gitlab-windows_";
const AGENT_ASSET_SUFFIX = "_windows_amd64.tar.gz";

// Returns the Windows amd64 release asset, or null (after logging) on failure.
export async function fetchReleaseAsset(
  apiBaseUrl: string,
  version: string,
): Promise<ReleaseAsset | null> {
  const url = `${apiBaseUrl}/harden-runner-agent/gitlab/windows/single/releases/${encodeURIComponent(version)}`;

  logInfo(`Fetching agent release ${version} from ${url}`);
  try {
    const assets = await fetchReleaseAssets(url);
    const asset = assets.find((candidate) => isAgentAsset(candidate.asset_name));
    if (!asset) {
      logError(`No Windows amd64 agent asset in agent release ${version}`);
      return null;
    }

    return asset;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`Fetching agent release ${version} failed: ${message}`);
    return null;
  }
}

// Reuses a matching tarball at tarballPath, otherwise downloads it.
export async function ensureVerifiedTarball(
  asset: ReleaseAsset,
  tarballPath: string,
): Promise<boolean> {
  if (fs.existsSync(tarballPath)) {
    if (checksumMatches(tarballPath, asset.checksum)) {
      logInfo(`GitlabAgent tarball=reused path=${tarballPath} checksum=verified`);
      return true;
    }

    logWarning(
      `GitlabAgent tarball=checksum-mismatch path=${tarballPath} action=replaced-with-download`,
    );
    fs.rmSync(tarballPath, { force: true });
  }

  if (await downloadVerifiedArchive(asset, tarballPath)) {
    logInfo(`GitlabAgent tarball=downloaded path=${tarballPath} checksum=verified`);
    return true;
  }

  logError(`Downloading a verified ${asset.asset_name} failed`);
  return false;
}

// asset_name becomes a local file name, so only accept the expected form.
export function isAgentAsset(fileName: string): boolean {
  return (
    path.basename(fileName) === fileName &&
    fileName.startsWith(AGENT_ASSET_PREFIX) &&
    fileName.endsWith(AGENT_ASSET_SUFFIX)
  );
}
