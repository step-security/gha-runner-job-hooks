import * as childProcess from "child_process";
import * as fs from "fs";
import * as path from "path";

type Run = (file: string, args: string[]) => string;

// Windows only: a new directory that only the current user, SYSTEM and
// Administrators can use. Files created in it inherit that.
export function createPrivateDir(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
  run: Run = runQuiet,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (platform !== "win32") {
    return;
  }
  fs.rmSync(dirPath, { recursive: true, force: true });
  fs.mkdirSync(dirPath);
  try {
    const sid = currentUserSid(run, env);
    run(system32(env, "icacls.exe"), icaclsArgs(dirPath, sid));
  } catch (error) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {}
    throw error;
  }
}

export function icaclsArgs(dirPath: string, sid: string): string[] {
  return [
    dirPath,
    "/inheritance:r",
    "/grant:r",
    `*${sid}:(OI)(CI)(F)`,
    "*S-1-5-18:(OI)(CI)(F)",
    "*S-1-5-32-544:(OI)(CI)(F)",
  ];
}

export function system32(env: NodeJS.ProcessEnv, exe: string): string {
  return path.win32.join(env.SystemRoot || "C:\\Windows", "System32", exe);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function currentUserSid(run: Run, env: NodeJS.ProcessEnv): string {
  const out = run(system32(env, "whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  const sid = out.trim().split(",").pop()?.replace(/"/g, "").trim() || "";
  if (!/^S-1-[0-9-]+$/.test(sid)) {
    throw new Error("could not resolve the current user");
  }
  return sid;
}

function runQuiet(file: string, args: string[]): string {
  return childProcess.execFileSync(file, args, {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
