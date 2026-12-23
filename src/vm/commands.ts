import { spawnSync } from "node:child_process";

export function command(executable: string, args: string[], timeout = 60_000): string {
  // Do not forward the VM key or Node startup overrides to system tools.
  const { STEP_API_KEY: _key, NODE_OPTIONS: _options, NODE_PATH: _nodePath, ...env } = process.env;
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true, timeout, env });
  if (result.status !== 0) throw new Error(`${executable} failed (${result.error?.message || result.status})`);
  return result.stdout;
}

export function powershell(script: string, timeout?: number): string {
  return command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`], timeout);
}
