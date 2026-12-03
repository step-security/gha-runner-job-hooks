import * as fs from "fs";
import * as path from "path";

export type NpmSource = {
  path: string;
  content: string;
  envKey?: string;
};

export type Preflight =
  { ok: true; source: NpmSource } | { ok: false; reason: string };

export type MergeOptions = {
  registryUrl: string;
  token: string;
  omitLockfileResolved: boolean;
};

export function npmPreflight(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  globalConfigPath: string | undefined,
  ownerUid?: number,
): Preflight {
  const envRegistry = findEnv(env, "npm_config_registry");
  if (envRegistry) {
    return {
      ok: false,
      reason: `${envRegistry.key} is set (${describeRegistry(envRegistry.value)})`,
    };
  }

  const userConfig = findEnv(env, "npm_config_userconfig");
  const sourcePath = userConfig
    ? userConfig.value
    : path.join(homeDir, ".npmrc");
  const content = readOwnedFile(sourcePath, ownerUid);
  if (content === undefined) {
    return {
      ok: false,
      reason: `${sourcePath} is not a regular file owned by the runner user`,
    };
  }
  const userRegistry = unscopedRegistry(content);
  if (userRegistry !== undefined && !isDefaultRegistry(userRegistry)) {
    return {
      ok: false,
      reason: `${sourcePath} sets registry to ${describeRegistry(userRegistry)}`,
    };
  }

  if (globalConfigPath) {
    const globalRegistry = unscopedRegistry(readIfExists(globalConfigPath));
    if (globalRegistry !== undefined && !isDefaultRegistry(globalRegistry)) {
      return {
        ok: false,
        reason: `the global npm config ${globalConfigPath} sets registry to ${describeRegistry(globalRegistry)}`,
      };
    }
  }

  return {
    ok: true,
    source: { path: sourcePath, content, envKey: userConfig?.key },
  };
}

export function mergeNpmrc(source: string, opts: MergeOptions): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";

  const registry = new URL(opts.registryUrl);
  if (!registry.pathname.endsWith("/")) {
    registry.pathname += "/";
  }
  const hostPrefix = `//${registry.host}/`;

  const kept = source.split(/\r?\n/).filter((line) => {
    const entry = parseLine(line);
    return (
      entry === undefined ||
      (entry.key !== "registry" && !entry.key.startsWith(hostPrefix))
    );
  });
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }

  kept.push(`registry=${registry.href}`);
  kept.push(`//${registry.host}${registry.pathname}:_authToken=${opts.token}`);
  if (opts.omitLockfileResolved) {
    kept.push("omit-lockfile-registry-resolved=true");
  }
  return kept.join(eol) + eol;
}

export function npmGlobalConfigPath(
  env: NodeJS.ProcessEnv,
  execPath: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const fromEnv = findEnv(env, "npm_config_globalconfig");
  if (fromEnv) {
    return fromEnv.value;
  }
  const prefix = findEnv(env, "npm_config_prefix");
  if (prefix) {
    return path.join(prefix.value, "etc", "npmrc");
  }
  if (platform === "win32") {
    return env.APPDATA
      ? path.win32.join(env.APPDATA, "npm", "etc", "npmrc")
      : undefined;
  }
  if (!execPath) {
    return undefined;
  }
  return path.join(path.dirname(path.dirname(execPath)), "etc", "npmrc");
}

export function findEnv(
  env: NodeJS.ProcessEnv,
  name: string,
): { key: string; value: string } | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted && value) {
      return { key, value };
    }
  }
  return undefined;
}

export function unscopedRegistry(content: string): string | undefined {
  let registry: string | undefined;
  for (const line of content.split(/\r?\n/)) {
    const entry = parseLine(line);
    if (entry?.key === "registry") {
      registry = entry.value;
    }
  }
  return registry;
}

export function isDefaultRegistry(value: string): boolean {
  if (value.includes("${")) {
    return false;
  }
  try {
    return DEFAULT_REGISTRY_HOSTS.includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function describeRegistry(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value.includes("${") ? value : "a value that is not a URL";
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFAULT_REGISTRY_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com"];

function parseLine(line: string): { key: string; value: string } | undefined {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith(";") || trimmed.startsWith("#")) {
    return undefined;
  }
  const eq = trimmed.indexOf("=");
  if (eq === -1) {
    return undefined;
  }
  let value = trimmed.slice(eq + 1).trim();
  if (
    value.length >= 2 &&
    (value[0] === '"' || value[0] === "'") &&
    value[value.length - 1] === value[0]
  ) {
    value = value.slice(1, -1);
  }
  return { key: trimmed.slice(0, eq).trim(), value };
}

// "" when missing; undefined when not a regular file owned by ownerUid.
function readOwnedFile(
  filePath: string,
  ownerUid: number | undefined,
): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (ownerUid !== undefined && stat.uid !== ownerUid)) {
      return undefined;
    }
    return fs.readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function readIfExists(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}
