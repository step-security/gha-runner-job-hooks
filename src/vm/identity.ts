import * as fs from "node:fs";
import * as path from "node:path";
import { Config } from "../lib/config";
import { logInfo } from "../lib/common";
import { readJsonFile } from "../lib/files";
import { isGHES } from "../lib/github-context";
import { verifyLegacyLinuxConfig } from "../linux/vm-agent";
import { verifyLegacyWindowsConfig } from "../windows/vm-agent";
import { writeJobFile } from "./artifacts";
import { getVmPaths, type VmRunnerSettings } from "./context";

export function resolveVmRunnerSettings(adoptLegacy: boolean): VmRunnerSettings {
  const windows = process.platform === "win32";
  const env = {
    customer: Config.agent.customer.trim(),
    apiKey: Config.agent.apiKey.trim(),
    serverName: Config.agent.serverName.trim(),
    persistent: windows ? undefined : Config.agent.persistent,
  };
  const enterprise = isGHES();
  const needsIdentity = !hasIdentity(env, enterprise);
  if (!needsIdentity && (windows || env.persistent !== undefined)) return env;

  const vm = getVmPaths(windows);
  const saved = fs.lstatSync(vm.identityFile, { throwIfNoEntry: false });
  if (saved) {
    verifyConfigFile(vm.identityFile, saved, windows, true);
    return mergeSettings(env, readSettings(vm.identityFile, windows));
  }

  // Never import credentials from a config belonging to an in-flight v2 job.
  if (!adoptLegacy || fs.lstatSync(vm.state, { throwIfNoEntry: false })) return env;
  const legacy = fs.lstatSync(vm.config, { throwIfNoEntry: false });
  if (!legacy) return env;
  verifyConfigFile(vm.config, legacy, windows, false);
  if (windows) verifyLegacyWindowsConfig(vm);
  else verifyLegacyLinuxConfig(vm);

  const imported = readSettings(vm.config, windows);
  const resolved = mergeSettings(env, imported);
  if (hasIdentity(resolved, enterprise) && (needsIdentity || imported.persistent !== undefined)) {
    // Save runner settings, not per-job fields or endpoint overrides.
    writeJobFile(vm.identityFile, {
      customer: imported.customer, api_key: imported.apiKey, server_name: imported.serverName,
      ...(imported.persistent !== undefined ? { is_persistent: imported.persistent } : {}),
    });
    logInfo("Imported VM hook settings from the legacy agent configuration");
  }
  return resolved;
}

function mergeSettings(env: VmRunnerSettings, stored: VmRunnerSettings): VmRunnerSettings {
  return {
    customer: env.customer || stored.customer,
    apiKey: env.apiKey || stored.apiKey,
    serverName: env.serverName || stored.serverName,
    persistent: env.persistent ?? stored.persistent,
  };
}

function hasIdentity(settings: VmRunnerSettings, enterprise: boolean): boolean {
  return Boolean(settings.apiKey && settings.customer && (!enterprise || settings.serverName));
}

function readSettings(file: string, windows: boolean): VmRunnerSettings {
  const value = readJsonFile(file);
  if (!value) throw new Error("Cannot read VM hook settings file");
  const field = (key: string) => typeof value[key] === "string" ? value[key].trim() : "";
  return {
    customer: field("customer"), apiKey: field("api_key"), serverName: field("server_name"),
    persistent: !windows && typeof value.is_persistent === "boolean" ? value.is_persistent : undefined,
  };
}

function verifyConfigFile(file: string, info: fs.Stats, windows: boolean, saved: boolean): void {
  if (!info.isFile() || info.nlink !== 1) throw new Error("VM hook identity must come from a regular file");
  // Windows provisioning must protect the agent root with administrator-only ACLs.
  if (windows) return;
  if (info.uid !== 0 || (info.mode & (saved ? 0o077 : 0o022))) {
    throw new Error("Unsafe VM hook identity configuration permissions");
  }
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const parent = fs.lstatSync(dir);
    if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022)) {
      throw new Error("VM hook identity requires a root-owned, non-writable directory path");
    }
    if (dir === path.dirname(dir)) break;
  }
}
