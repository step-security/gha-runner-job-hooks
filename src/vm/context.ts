import * as fs from "node:fs";
import * as path from "node:path";
import { Config } from "../lib/config";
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
  const { root, defaultRoot, files } = windows ? Config.windows : Config.linux;
  const kind = selectKind(windows, Config.agent.persistent, isCodeBuild(), Config.agent.variant);
  const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" && !windows ? "arm64" : null;
  if (!arch || root !== defaultRoot) throw new Error(`VM v2 requires a supported architecture and agent root ${defaultRoot}`);

  const ctx = getGithubRunContext();
  const enterprise = isGHES();
  const owner = getScopedOwner(ctx.owner, Config.agent.customer, Config.agent.serverName);
  const attempt = process.env.GITHUB_RUN_ATTEMPT || "";
  if (!owner || !ctx.owner || !ctx.repo || !ctx.workflow || !ctx.job || !ctx.runId || !attempt) {
    throw new Error("Incomplete GitHub VM job context");
  }
  return {
    kind, arch, enterprise, root, files, owner, ctx, attempt,
    custom: Config.hookMode === "custom-vm",
    config: windows ? Config.windows.files.agentConfig : Config.linux.files.agentJson,
    state: path.join(root, ".step-vm-runtime"),
    pidFile: path.join(root, "agent.pid"),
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

function isKubernetes(windows: boolean): boolean {
  return Boolean(process.env.KUBERNETES_SERVICE_HOST ||
    process.env.GITHUB_ACTIONS_RUNNER_EXTRA_USER_AGENT?.includes("actions-runner-controller/") ||
    (!windows && (fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token") ||
      (process.env.KUBERNETES_PORT !== undefined && fs.existsSync("/__w")))));
}
