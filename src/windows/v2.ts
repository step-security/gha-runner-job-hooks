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

export function protectWindowsRoot(root: string, create: boolean): boolean {
  // Encode the path rather than interpolate it as PowerShell source.
  const encoded = Buffer.from(root, "utf8").toString("base64");
  const result = powershell(`
    $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
    $create = $${create}
    $sidType = [Security.Principal.SecurityIdentifier]
    $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $ancestors = [Collections.Generic.Stack[string]]::new()
    for ($parent = [IO.Directory]::GetParent($p); $parent; $parent = $parent.Parent) {
      $ancestors.Push($parent.FullName)
    }
    # Creation of siblings is allowed (for example on C:\\). Changes that can
    # replace the directory or undermine a child's ACL are not allowed.
    $rights = [Security.AccessControl.FileSystemRights] 'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes'
    foreach ($dir in $ancestors) {
      if (-not (Test-Path -LiteralPath $dir)) {
        if (-not $create) { 'missing'; return }
        throw 'Agent root parent directory must be provisioned'
      }
      $item = Get-Item -LiteralPath $dir -Force
      if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe agent root parent' }
      $parentAcl = Get-Acl -LiteralPath $dir
      if ($parentAcl.GetOwner($sidType).Value -notin $trusted) { throw 'Unsafe agent root parent owner' }
      foreach ($entry in $parentAcl.GetAccessRules($true, $true, $sidType)) {
        if ($entry.AccessControlType -eq 'Allow' -and $entry.IdentityReference.Value -notin $trusted -and
            -not ($entry.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            ($entry.FileSystemRights -band $rights)) { throw 'Unsafe agent root parent permissions' }
      }
    }
    if (-not (Test-Path -LiteralPath $p)) {
      if (-not $create) { 'missing'; return }
      $null = [IO.Directory]::CreateDirectory($p)
    }
    $item = Get-Item -LiteralPath $p -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe agent root' }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
      $id = [Security.Principal.SecurityIdentifier]::new($sid)
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $p -AclObject $acl
    'ready'
  `).trim();
  if (result === "missing" && !create) return false;
  if (result !== "ready") throw new Error("Could not protect the Windows agent root");
  return true;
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
