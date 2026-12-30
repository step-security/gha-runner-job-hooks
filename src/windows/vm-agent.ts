import { logInfo, logWarning, waitForCondition, waitForFile } from "../lib/common";
import { Config, windowsAgentFiles, windowsAgentRuntimeRoot } from "../lib/config";
import { removeFileIfExists } from "../lib/files";
import { emitWindowsMarker } from "../lib/markers";
import { command, powershell } from "../vm/commands";
import type { VmJobContext } from "../vm/context";
import { prejobPolicySignal } from "./scope";

const { serviceName } = Config.windows;

type WindowsInstall = Pick<VmJobContext, "files" | "config">;

export function verifyLegacyWindowsConfig(vm: WindowsInstall): void {
  const current = service(serviceName);
  const args = current?.PathName.trim().match(/^(?:"[^"]+"|[^\s]+)\s+--config\s+(?:"([^"]+)"|([^\s]+))$/i);
  if (!current || current.State !== "Stopped" || !matches(vm, current) ||
      (args?.[1] ?? args?.[2])?.toLowerCase() !== vm.config.toLowerCase()) {
    throw new Error("Cannot verify a stopped legacy Windows service and its config");
  }
}

export function checkWindowsInstall(vm: VmJobContext): void {
  const current = service(serviceName);
  if (current && (!matches(vm, current) || current.State !== "Stopped")) {
    throw new Error("Windows agent service is running or does not belong to this installation");
  }
}

export function startWindows(vm: VmJobContext): void {
  const name = serviceName;
  const current = service(name);
  const binPath = `"${vm.files.agentBinary}" --config "${vm.config}"`;
  if (current) {
    if (!matches(vm, current) || current.State !== "Stopped") throw new Error("Will not reconfigure an unexpected or active Windows service");
    command("sc.exe", ["config", name, "binPath=", binPath, "start=", "demand"]);
  } else {
    command("sc.exe", ["create", name, "binPath=", binPath, "start=", "demand"]);
  }
  command("sc.exe", ["start", name]);
}

export async function signalWindowsPreJobPolicy(vm: VmJobContext, correlationId: string): Promise<void> {
  const { repo, workflow, runId } = vm.ctx;
  // Released agents write the acknowledgment under C:\\agent even with a custom root.
  const ready = windowsAgentFiles(windowsAgentRuntimeRoot).ready(correlationId);
  try {
    emitWindowsMarker(prejobPolicySignal(vm.owner, repo, workflow, runId, correlationId));
    if (await waitForFile(ready, 60, 1000)) {
      removeFileIfExists(ready);
      logInfo("Windows agent finished processing pre-job policy");
    } else {
      logWarning("Windows pre-job policy acknowledgment timed out; workflow will continue");
    }
  } catch {
    logWarning("Could not complete Windows pre-job policy signaling; workflow will continue");
  }
}

export function signalWindowsJobEnd(): void {
  // The agent observes quser.exe start, even when no user is signed in.
  powershell("query user; exit 0", 5000);
}

export function windowsRunning(vm: VmJobContext): boolean {
  const current = service(serviceName);
  return Boolean(current && matches(vm, current) && current.State === "Running");
}

export async function stopWindows(vm: VmJobContext): Promise<void> {
  const name = serviceName;
  const current = service(name);
  if (!current || current.State === "Stopped") return;
  if (!matches(vm, current)) throw new Error("Will not stop an unexpected Windows service");
  if (current.State !== "Stop Pending") command("sc.exe", ["stop", name]);
  const stopped = await waitForCondition(() => {
    const next = service(name);
    return !next || next.State === "Stopped";
  }, 30);
  if (!stopped.matched) throw new Error("Windows agent service failed to stop");
}

type Service = { State: string; PathName: string };
function service(name: string): Service | null {
  const value = powershell(`$s = Get-CimInstance Win32_Service -Filter "Name='${name}'"; if ($s) { $s | Select-Object State,PathName | ConvertTo-Json -Compress } else { 'null' }`);
  return JSON.parse(value.trim()) as Service | null;
}

function matches(vm: WindowsInstall, target: Service): boolean {
  const exe = /^"([^"]+)"|^([^\s]+)/.exec(target.PathName.trim());
  return (exe?.[1] ?? exe?.[2])?.toLowerCase() === vm.files.agentBinary.toLowerCase();
}
