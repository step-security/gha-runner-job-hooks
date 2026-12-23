import { waitForCondition } from "../lib/common";
import { Config } from "../lib/config";
import { command, powershell } from "../vm/commands";
import type { VmJobContext } from "../vm/context";

const { serviceName } = Config.windows;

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

export function protectWindowsRoot(): void {
  powershell(String.raw`
    $p = 'C:\agent'
    if ((Get-Item -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe agent root' }
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
      $id = [System.Security.Principal.SecurityIdentifier]::new($sid)
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $p -AclObject $acl
  `);
}

type Service = { State: string; PathName: string };
function service(name: string): Service | null {
  const value = powershell(`$s = Get-CimInstance Win32_Service -Filter "Name='${name}'"; if ($s) { $s | Select-Object State,PathName | ConvertTo-Json -Compress } else { 'null' }`);
  return JSON.parse(value.trim()) as Service | null;
}

function matches(vm: VmJobContext, target: Service): boolean {
  const exe = /^"([^"]+)"|^([^\s]+)/.exec(target.PathName.trim());
  return (exe?.[1] ?? exe?.[2])?.toLowerCase() === vm.files.agentBinary.toLowerCase();
}
