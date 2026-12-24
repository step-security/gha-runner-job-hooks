import { getWithRetry } from "./common";
import { Config } from "./config";
import type { ReleaseAsset } from "./agent-release";

export type TargetRequest = {
  owner: string;
  os: "linux" | "windows";
  arch: "amd64" | "arm64";
  variant: "alpha" | "bravo" | "default";
  apiKey: string;
};

export class TargetVersionError extends Error {
  constructor(readonly statusCode: number, readonly code: string) {
    super(`Agent target lookup failed: ${code}${statusCode ? ` (HTTP ${statusCode})` : ""}`);
    this.name = "TargetVersionError";
  }
}

export async function fetchTargetVersion(request: TargetRequest): Promise<{ tag: string; asset: ReleaseAsset }> {
  if (!request.owner || !request.apiKey.trim()) throw new TargetVersionError(0, "INVALID_REQUEST");
  const base = Config.api.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${base}/github/${encodeURIComponent(request.owner)}/harden-runner-agent/target-version`);
  if (url.protocol !== "https:") throw new TargetVersionError(0, "INSECURE_API_URL");
  url.search = new URLSearchParams({ os: request.os, arch: request.arch, variant: request.variant }).toString();

  const response = await getWithRetry(url, {
    ...Config.hooks.retry, headers: { Authorization: `vm-api-key ${request.apiKey}` },
  }).catch(() => { throw new TargetVersionError(0, "TRANSPORT_ERROR"); });
  if (response.statusCode !== 200) {
    const code = parseBody(response.body)?.code;
    throw new TargetVersionError(response.statusCode,
      response.statusCode === 409 && (code === "POLICY_DISABLED" || code === "TARGET_UNAVAILABLE") ? code : "HTTP_ERROR");
  }

  const release = parseBody(response.body);
  const tag = release?.tag;
  if (typeof tag !== "string" || !/^[a-z0-9._+-]+$/i.test(tag) || !Array.isArray(release?.assets)) {
    throw new TargetVersionError(200, "INVALID_TARGET");
  }
  const expected = expectedAssetName(tag, request);
  const matches = release.assets.filter((asset) => expected && typeof asset?.asset_name === "string" &&
    asset.asset_name.toLowerCase() === expected);
  const [asset] = matches;
  if (matches.length !== 1 || typeof asset.checksum !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(asset.checksum) ||
      !isHttpsUrl(asset.primary_download_url) || (asset.fallback_download_url !== undefined && !isHttpsUrl(asset.fallback_download_url))) {
    throw new TargetVersionError(200, "INVALID_TARGET");
  }
  return { tag, asset };
}

function expectedAssetName(tag: string, { os, arch, variant }: TargetRequest): string | undefined {
  const version = tag.toLowerCase().replace(/^v/, "");
  if (os === "windows") {
    if (arch !== "amd64" || variant !== "default") return;
    return `harden-runner-agent-windows_${version.replace(/-win$/, "")}_windows_amd64.tar.gz`;
  }
  if (variant === "default") return;
  const prefix = variant === "bravo" ? "harden-runner-bravo" : "harden-runner";
  return `${prefix}_${version}_linux_${arch}.tar.gz`;
}

function parseBody(body: string): Record<string, unknown> | undefined {
  try { return JSON.parse(body); } catch { return; }
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}
