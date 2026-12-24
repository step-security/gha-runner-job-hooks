import * as fs from "node:fs";
import * as path from "node:path";
import { Config, linuxAgentFiles, windowsAgentFiles, windowsAgentRuntimeRoot } from "../lib/config";
import { getGithubRunContext, getScopedOwner, isGHES } from "../lib/github-context";
import type { PolicyStoreConfig } from "../lib/policy";
import { isCodeBuild } from "../linux/runtime";

export type Kind = "alpha" | "bravo" | "windows";

export function useVmV2(): boolean {
  const windows = process.platform === "win32";
  return selectVmV2(Config.hooks.vmV2, process.platform, Config.hookMode,
    Config.hooks.vmV2 && isKubernetes(windows));
}

export function getVmJobContext() {
  const windows = process.platform === "win32";
  const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" && !windows ? "arm64" : null;
  if (!arch) throw new Error(`Unsupported VM v2 architecture: ${process.arch}`);
  const paths = windows ? path.win32 : path.posix;
  const root = normalizeAgentRoot(windows ? Config.windows.root : Config.linux.root, windows);
  const files = windows ? windowsAgentFiles(root, windowsAgentRuntimeRoot) : linuxAgentFiles(root);
  const kind = selectKind(windows, Config.agent.persistent, isCodeBuild(), Config.agent.variant);

  const ctx = getGithubRunContext();
  const enterprise = isGHES();
  const owner = getScopedOwner(ctx.owner, Config.agent.customer, Config.agent.serverName);
  const attempt = process.env.GITHUB_RUN_ATTEMPT || "";
  if (!owner || !ctx.owner || !ctx.repo || !ctx.workflow || !ctx.job || !ctx.runId || !attempt) {
    throw new Error("Required GitHub job context is missing");
  }
  return {
    kind, arch, enterprise, root, files, owner, ctx, attempt,
    custom: Config.hookMode === "custom-vm",
    config: "agentConfig" in files ? files.agentConfig : files.agentJson,
    state: paths.join(root, ".step-vm-runtime"),
    pidFile: paths.join(root, "agent.pid"),
  } as const;
}

export type VmJobContext = ReturnType<typeof getVmJobContext>;

export function selectKind(windows: boolean, persistent: boolean, codeBuild: boolean, variant?: string): Kind {
  if (windows) return "windows";
  if (codeBuild) return "bravo";
  if (!variant) return persistent ? "bravo" : "alpha";
  if (variant === "alpha" || variant === "bravo") return variant;
  throw new Error("STEP_AGENT_VARIANT must be alpha or bravo");
}

export function jobConfig(
  vm: Pick<VmJobContext, "kind" | "custom" | "enterprise" | "owner" | "ctx" | "attempt">,
  correlationId: string,
  policy: PolicyStoreConfig | null,
) {
  // Bravo uses the keyless self-hosted upload-on-SIGTERM path.
  const hosted = vm.kind === "windows" || (vm.custom && vm.kind === "alpha");
  let allowed = policy?.allowedEndpoints ?? "";
  if (vm.enterprise && policy?.egressPolicy === "block" && !policy.deniedEndpoints && process.env.GITHUB_SERVER_URL) {
    const host = new URL(process.env.GITHUB_SERVER_URL).hostname;
    if (!allowed.split(/\s+/).includes(`${host}:*`)) allowed = `${allowed} ${host}:*`.trim();
  }
  return {
    repo: `${vm.owner}/${vm.ctx.repo}`,
    workflow: vm.ctx.workflow,
    run_id: vm.ctx.runId,
    hook_job: vm.ctx.job,
    hook_run_attempt: vm.attempt,
    correlation_id: correlationId,
    working_directory: vm.ctx.workspace,
    runner_work_directory: vm.ctx.workspace,
    customer: Config.agent.customer,
    ...(vm.enterprise ? { server_name: Config.agent.serverName, is_ghes: true } : {}),
    api_key: Config.agent.apiKey,
    api_url: Config.api.baseUrl,
    telemetry_url: Config.api.telemetryUrl,
    is_github_hosted: hosted,
    private: process.env.GITHUB_REPOSITORY_VISIBILITY === "private",
    ...(vm.kind !== "windows" ? { is_persistent: Config.agent.persistent } : {}),
    ...(policy?.policyName ? { policy_name: policy.policyName } : {}),
    egress_policy: policy?.egressPolicy || "audit",
    allowed_endpoints: allowed,
    denied_endpoints: policy?.deniedEndpoints ?? "",
  };
}

export function selectVmV2(enabled: boolean, platform: string, mode: string, kubernetes: boolean): boolean {
  return enabled && !kubernetes && (platform === "linux" || platform === "win32") &&
    (mode === "vm" || mode === "custom-vm");
}

export function normalizeAgentRoot(input: string, windows: boolean): string {
  const paths = windows ? path.win32 : path.posix;
  const setting = windows ? "STEP_AGENT_ROOT_WINDOWS" : "STEP_AGENT_ROOT";
  if (input.includes("\0") || (windows ? !/^[a-z]:[\\/]/i.test(input) : !paths.isAbsolute(input))) {
    throw new Error(`${setting} must be an absolute path on a local drive`);
  }
  const root = paths.resolve(input);
  const volume = paths.parse(root).root;
  if (root === volume) throw new Error(`${setting} must be a dedicated directory, not the filesystem root`);
  if (windows && root.slice(volume.length).split("\\").some((part) => /[<>:"|?*\x00-\x1f]|[. ]$/.test(part))) {
    throw new Error(`${setting} contains an invalid path component`);
  }
  return root;
}

function isKubernetes(windows: boolean): boolean {
  return Boolean(process.env.KUBERNETES_SERVICE_HOST ||
    process.env.GITHUB_ACTIONS_RUNNER_EXTRA_USER_AGENT?.includes("actions-runner-controller/") ||
    (!windows && (fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token") ||
      (process.env.KUBERNETES_PORT !== undefined && fs.existsSync("/__w")))));
}
