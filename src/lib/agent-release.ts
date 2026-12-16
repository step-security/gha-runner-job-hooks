import * as crypto from "crypto";
import * as fs from "fs";

import { getWithRetry, httpDownload, logInfo, logWarning } from "./common";
import { Config } from "./config";

export type ReleaseAsset = {
  asset_name: string;
  checksum: string;
  primary_download_url: string;
  fallback_download_url?: string;
};

const DOWNLOAD_TIMEOUT_MS = 30000;

export async function fetchReleaseAssets(url: string): Promise<ReleaseAsset[]> {
  const { statusCode, body } = await getWithRetry(url, Config.hooks.retry);
  if (statusCode !== 200) {
    throw new Error(`HTTP ${statusCode}`);
  }
  return (JSON.parse(body) as { assets?: ReleaseAsset[] }).assets ?? [];
}

export async function downloadVerifiedArchive(
  asset: ReleaseAsset,
  archivePath: string,
): Promise<boolean> {
  for (const url of [asset.primary_download_url, asset.fallback_download_url]) {
    if (!url) {
      continue;
    }

    try {
      await httpDownload(url, archivePath, DOWNLOAD_TIMEOUT_MS);
    } catch {
      fs.rmSync(archivePath, { force: true });
      continue;
    }

    if (checksumMatches(archivePath, asset.checksum)) {
      logInfo("Agent archive checksum verification passed");
      return true;
    }
    logWarning("Agent archive checksum verification failed");
    fs.rmSync(archivePath, { force: true });
  }

  logWarning("Agent archive download or checksum verification failed");
  return false;
}

export function checksumMatches(filePath: string, expected: string): boolean {
  const digest = crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
  return `sha256:${digest}` === expected.trim().toLowerCase();
}
