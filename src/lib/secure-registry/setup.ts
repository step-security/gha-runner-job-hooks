import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { logInfo, logNoticeAnnotation, logWarning } from "../common";
import { Config } from "../config";
import { isGHES } from "../github-context";
import { createPrivateDir } from "./acl";
import { buildDeclaredClaims } from "./claims";
import { mergeNpmrc, npmGlobalConfigPath, npmPreflight } from "./npmrc";
import { createSession, SessionResult } from "./session";
import { NPMRC_NAME, secureRegistryDir, writeState } from "./state";

export type SetupOptions = {
  enabled: boolean;
  correlationId: string;
  apiKey?: string;
  runner?: "arc";
  env?: NodeJS.ProcessEnv;
  apiBaseUrl?: string;
};

export type SetupOutcome =
  | { status: "off" | "skipped" | "failed" | "no-npm" }
  | { status: "configured"; npmrcPath: string; registryHost: string };

const LOG = "secure-registry:";
const ANNOTATION_TITLE = "StepSecurity secure-registry";
const SKIP_SUFFIX = "npm stays on the default registry.";

// Configures npm for the job. Fails open.
export async function setupSecureRegistry(
  options: SetupOptions,
): Promise<SetupOutcome> {
  if (!options.enabled) {
    return { status: "off" };
  }

  try {
    return await configureNpm(options);
  } catch (error) {
    logWarning(`${LOG} setup failed: ${errorMessage(error)}. ${SKIP_SUFFIX}`);
    return { status: "failed" };
  }
}

async function configureNpm(options: SetupOptions): Promise<SetupOutcome> {
  const env = options.env ?? process.env;
  const runnerTemp = env.RUNNER_TEMP;
  const githubEnv = env.GITHUB_ENV;
  if (!runnerTemp || !githubEnv) {
    skipNotice("RUNNER_TEMP or GITHUB_ENV is not set");
    return { status: "skipped" };
  }

  const preflight = npmPreflight(
    env,
    runnerHomeDir(env),
    npmGlobalConfigPath(env, process.execPath),
    sudoCaller(env)?.uid,
  );
  if (preflight.ok === false) {
    skipNotice(preflight.reason);
    return { status: "skipped" };
  }

  const dir = secureRegistryDir(runnerTemp);
  createPrivateDir(dir);

  const baseUrl = options.apiBaseUrl ?? Config.api.baseUrl;
  const result = await createSession(
    baseUrl,
    {
      claims: buildDeclaredClaims(env),
      correlationId: options.correlationId,
      apiKey: options.apiKey,
      runner: options.runner,
      ...serverIdentity(env),
    },
    {
      ...Config.hooks.retry,
      timeoutMs: Config.secureRegistry.sessionTimeoutMs,
    },
  );
  if (result.status !== 200 && result.status !== 201) {
    reportSessionFailure(result);
    return { status: "failed" };
  }

  const session = result.body;
  if (session.token) {
    console.log(`::add-mask::${session.token}`);
  }
  printNotices(result);
  if (!session.token) {
    logInfo(`${LOG} every ecosystem is off, nothing to configure`);
    return { status: "no-npm" };
  }

  writeState(dir, { token: session.token });

  for (const ecosystem of Object.keys(session.registries ?? {})) {
    if (ecosystem !== "npm") {
      logInfo(`${LOG} the job hooks configure npm only, ignoring ${ecosystem}`);
    }
  }

  const registryUrl = session.registries?.npm;
  if (!registryUrl) {
    logInfo(`${LOG} npm is off, nothing to configure`);
    return { status: "no-npm" };
  }
  const registry = parseHttpsUrl(registryUrl);
  if (!registry) {
    logWarning(
      `${LOG} the session API returned an invalid npm registry URL. ${SKIP_SUFFIX}`,
    );
    return { status: "failed" };
  }

  const npmrcPath = path.join(dir, NPMRC_NAME);
  writeJobNpmrc(
    npmrcPath,
    mergeNpmrc(preflight.source.content, {
      registryUrl,
      token: session.token,
      omitLockfileResolved: session.config?.npm?.lockfile_resolved === "omit",
    }),
    env,
  );
  appendGithubEnv(
    githubEnv,
    preflight.source.envKey ?? "NPM_CONFIG_USERCONFIG",
    npmrcPath,
  );

  if (preflight.source.content !== "") {
    logInfo(`${LOG} merged existing npm config from ${preflight.source.path}`);
  }
  logInfo(
    `${LOG} npm installs now go through ${registry.origin}${registry.pathname}`,
  );
  return { status: "configured", npmrcPath, registryHost: registry.host };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function skipNotice(reason: string): void {
  logNoticeAnnotation(ANNOTATION_TITLE, `Skipped: ${reason}. ${SKIP_SUFFIX}`);
}

function reportSessionFailure(result: SessionResult): void {
  const { status, body } = result;
  const code = body.code ? `, ${body.code}` : "";
  const message = `secure-registry is not available for this job (HTTP ${status}${code})`;
  if (status === 403 || status === 429) {
    skipNotice(message);
    return;
  }
  logWarning(`${LOG} ${message}. ${SKIP_SUFFIX}`);
}

function printNotices(result: SessionResult): void {
  for (const notice of result.body.notices ?? []) {
    if (notice?.message) {
      logInfo(`${LOG} ${notice.message}`);
    }
  }
}

function writeJobNpmrc(
  npmrcPath: string,
  content: string,
  env: NodeJS.ProcessEnv,
): void {
  fs.rmSync(npmrcPath, { force: true });
  const mode = Config.secureRegistry.npmrcMode;
  const fd = fs.openSync(npmrcPath, "wx", mode);
  try {
    fs.fchmodSync(fd, mode);
    const owner = sudoCaller(env);
    if (owner) {
      fs.fchownSync(fd, owner.uid, owner.gid);
    }
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function appendGithubEnv(githubEnv: string, key: string, value: string): void {
  let prefix = "";
  try {
    const size = fs.statSync(githubEnv).size;
    if (size > 0) {
      const fd = fs.openSync(githubEnv, "r");
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      fs.closeSync(fd);
      prefix = last.toString() === "\n" ? "" : "\n";
    }
  } catch {}
  fs.appendFileSync(githubEnv, `${prefix}${key}=${value}\n`, "utf8");
}

function serverIdentity(
  env: NodeJS.ProcessEnv,
): { customer: string; serverName: string } | undefined {
  const customer = (env.STEP_CUSTOMER || "").trim();
  const serverName = (env.STEP_SERVER_NAME || "").trim();
  if (!isGHES(env.GITHUB_SERVER_URL) || !customer || !serverName) {
    return undefined;
  }
  return { customer, serverName };
}

function sudoCaller(
  env: NodeJS.ProcessEnv,
): { uid: number; gid: number; user: string } | undefined {
  if (typeof process.geteuid !== "function" || process.geteuid() !== 0) {
    return undefined;
  }
  const uid = Number.parseInt(env.SUDO_UID || "", 10);
  const gid = Number.parseInt(env.SUDO_GID || "", 10);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid === 0) {
    return undefined;
  }
  return { uid, gid, user: env.SUDO_USER || "" };
}

function runnerHomeDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    return os.homedir();
  }
  const caller = sudoCaller(env);
  if (caller?.user) {
    const home = passwdHome(caller.user);
    if (home) {
      return home;
    }
  }
  return env.HOME || os.homedir();
}

function passwdHome(user: string): string {
  try {
    for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
      const fields = line.split(":");
      if (fields[0] === user && fields.length >= 6) {
        return fields[5];
      }
    }
  } catch {}
  return "";
}

function parseHttpsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : String(error);
}
