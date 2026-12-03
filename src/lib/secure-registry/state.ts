import * as fs from "fs";
import * as path from "path";

export const NPMRC_NAME = "stepsecurity-sr.npmrc";
const STATE_NAME = ".stepsecurity-sr-state.json";
const WINDOWS_DIR = "stepsecurity-sr";

// Where the job's npm config and state live.
export function secureRegistryDir(
  runnerTemp: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? path.join(runnerTemp, WINDOWS_DIR) : runnerTemp;
}

export type SecureRegistryState = {
  token: string;
};

export function writeState(
  runnerTemp: string,
  state: SecureRegistryState,
): void {
  const statePath = path.join(runnerTemp, STATE_NAME);
  fs.rmSync(statePath, { force: true });
  const fd = fs.openSync(statePath, "wx", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(state), "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// Regular files owned by the hook user only.
export function readState(runnerTemp: string): SecureRegistryState | undefined {
  const statePath = path.join(runnerTemp, STATE_NAME);
  let fd: number;
  try {
    fd = fs.openSync(
      statePath,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }

  try {
    const stat = fs.fstatSync(fd);
    const euid = typeof process.geteuid === "function" ? process.geteuid() : -1;
    if (!stat.isFile() || (euid >= 0 && stat.uid !== euid)) {
      return undefined;
    }
    const parsed = JSON.parse(fs.readFileSync(fd, "utf8")) as unknown;
    const token = (parsed as { token?: unknown } | null)?.token;
    return typeof token === "string" && token ? { token } : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

export function removeState(runnerTemp: string): void {
  removeQuietly(path.join(runnerTemp, STATE_NAME));
}

export function removeQuietly(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best effort.
  }
}
