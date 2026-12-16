import {
  getWithRetry,
  logErrorAnnotation,
  logInfo,
  logWarning,
  terminateRunnerWorker,
} from "./common";
import type { ReleaseAsset } from "./agent-release";
import { Config } from "./config";

export type AgentReleaseResponse = {
  provider?: string;
  os?: string;
  topology?: string;
  tag: string;
  repo?: string;
  published_at?: string;
  assets: ReleaseAsset[];
};

export type TargetVersion = {
  tag: string;
  asset: ReleaseAsset;
};

export type TargetVersionRequest = {
  owner: string;
  os: "linux" | "windows";
  arch: "amd64" | "arm64";
  variant: "alpha" | "bravo" | "default";
  apiKey: string;
};

export class TargetVersionError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "TargetVersionError";
  }
}

export function logAgentAutoUpdateStatus(available: boolean): void {
  logInfo(
    `event=agent_auto_update_status available=${available} enabled=${available && Config.agent.autoUpdate}`,
  );
}

export async function fetchAgentUpdateTarget(
  request: TargetVersionRequest,
): Promise<TargetVersion | null> {
  try {
    const target = await fetchTargetVersion(request);
    logInfo(`event=agent_auto_update_target tag=${target.tag}`);
    return target;
  } catch (error) {
    logTargetVersionFailure(error);
    return null;
  }
}

export function logTargetVersionFailure(error: unknown): void {
  const status = error instanceof TargetVersionError ? error.statusCode : 0;
  const code = error instanceof TargetVersionError ? error.code : "";
  const reason = targetFailureReason(status, code);
  logWarning(
    `event=agent_auto_update_outcome outcome=target_unavailable reason=${reason} http_status=${status || "none"}`,
  );
}

export function stopJobForAgentUpdate(reason: string): never {
  logErrorAnnotation(
    "StepSecurity agent auto-update",
    `StepSecurity hooks are stopping this job because ${reason}.`,
  );
  terminateRunnerWorker();
  process.exit(1);
}

async function fetchTargetVersion(
  request: TargetVersionRequest,
): Promise<TargetVersion> {
  if (!request.owner || !request.apiKey) {
    throw new TargetVersionError(
      "Missing runner identity",
      0,
      "INVALID_REQUEST",
    );
  }

  const baseUrl = Config.api.baseUrl.replace(/\/+$/, "");
  const url = new URL(
    `${baseUrl}/github/${encodeURIComponent(request.owner)}/harden-runner-agent/target-version`,
  );
  url.searchParams.set("os", request.os);
  url.searchParams.set("arch", request.arch);
  url.searchParams.set("variant", request.variant);
  if (url.protocol !== "https:") {
    throw new TargetVersionError(
      "Agent target API URL must use HTTPS",
      0,
      "INSECURE_API_URL",
    );
  }

  let statusCode: number;
  let body: string;
  try {
    const response = await getWithRetry(url, {
      ...Config.hooks.retry,
      headers: { Authorization: `vm-api-key ${request.apiKey}` },
    });
    statusCode = response.statusCode;
    body = response.body;
  } catch {
    throw new TargetVersionError(
      "Agent target request failed during transport",
      0,
      "TRANSPORT_ERROR",
    );
  }

  if (statusCode !== 200) {
    throw new TargetVersionError(
      `Agent target request failed with HTTP ${statusCode}`,
      statusCode,
      readErrorCode(body),
    );
  }

  const target = parseTargetVersion(body, request);
  if (!target) {
    throw new TargetVersionError(
      "Agent target response is invalid or incompatible",
      statusCode,
      "INVALID_TARGET",
    );
  }
  return target;
}

function parseTargetVersion(
  body: string,
  request: TargetVersionRequest,
): TargetVersion | null {
  try {
    const release = JSON.parse(body) as Partial<AgentReleaseResponse>;
    if (!isSafeTag(release.tag) || !Array.isArray(release.assets)) {
      return null;
    }

    const matches = release.assets.filter((asset) =>
      isCompatibleAssetName(asset.asset_name, release.tag, request),
    );
    if (matches.length !== 1 || !isValidAsset(matches[0])) {
      return null;
    }

    return { tag: release.tag, asset: matches[0] };
  } catch {
    return null;
  }
}

function isValidAsset(asset: ReleaseAsset): boolean {
  return (
    /^sha256:[0-9a-f]{64}$/i.test(asset.checksum || "") &&
    isHttpsUrl(asset.primary_download_url) &&
    (asset.fallback_download_url === undefined ||
      isHttpsUrl(asset.fallback_download_url))
  );
}

function isCompatibleAssetName(
  name: string | undefined,
  tag: string | undefined,
  request: TargetVersionRequest,
): boolean {
  if (!name || !tag || name.includes("/") || name.includes("\\")) {
    return false;
  }
  const normalizedName = name.toLowerCase();
  let version = tag.toLowerCase().replace(/^v/, "");
  if (request.os === "windows") {
    version = version.replace(/-win$/, "");
    return (
      request.arch === "amd64" &&
      request.variant === "default" &&
      normalizedName ===
        `harden-runner-agent-windows_${version}_windows_amd64.tar.gz`
    );
  }

  const prefix =
    request.variant === "bravo" ? "harden-runner-bravo_" : "harden-runner_";
  return normalizedName === `${prefix}${version}_linux_${request.arch}.tar.gz`;
}

function isHttpsUrl(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeTag(value: string | undefined): value is string {
  return Boolean(value && /^[A-Za-z0-9._+-]+$/.test(value));
}

function readErrorCode(body: string): string {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    return typeof code === "string" ? code : "HTTP_ERROR";
  } catch {
    return "HTTP_ERROR";
  }
}

function targetFailureReason(status: number, code: string): string {
  if (status === 409 && code === "POLICY_DISABLED") return "policy_disabled";
  if (status === 409 && code === "TARGET_UNAVAILABLE") return "target_unavailable";
  if (code === "INVALID_TARGET") return "invalid_target";
  return status ? "target_http_error" : "target_request_failed";
}
