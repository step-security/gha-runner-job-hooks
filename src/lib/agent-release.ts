import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { httpDownload, logWarning } from "./common";

export type ReleaseAsset = {
  asset_name: string;
  checksum: string;
  primary_download_url: string;
  fallback_download_url?: string;
};

export async function downloadVerifiedArchive(asset: ReleaseAsset, archivePath: string): Promise<void> {
  for (const url of [asset.primary_download_url, asset.fallback_download_url]) {
    if (!url) continue;
    try {
      await httpDownload(url, archivePath, 30_000);
      if (checksumMatches(archivePath, asset.checksum)) return;
    } catch {
      // The same asset may be available from the fallback mirror.
    }
    fs.rmSync(archivePath, { force: true });
    logWarning("Could not download or verify the agent archive from a release mirror");
  }
  throw new Error("No agent archive download could be verified");
}

export function checksumMatches(file: string, expected: string): boolean {
  const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  return `sha256:${digest}` === expected.trim().toLowerCase();
}
