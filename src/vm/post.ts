import { logInfo, logWarning } from "../lib/common";
import { Config } from "../lib/config";
import { AGENT_LOG_GROUP, printFileGroup, printLogGroup } from "../lib/files";
import { cleanupSecureRegistry } from "../lib/secure-registry";
import { fetchAndAppendSummary } from "../lib/summary";
import { cleanupArtifacts, openRoot, readJobCorrelation } from "./artifacts";
import { getVmJobContext, type VmJobContext } from "./context";
import { finishAgent, runtimeForPost } from "./runtime";

export async function runVmPostJobHook(): Promise<void> {
  const job = getVmJobContext();
  if (!openRoot(job, false)) return;
  const correlationId = readJobCorrelation(job);
  if (!correlationId) return;

  logInfo("POST-JOB HOOK: Finalizing job monitoring...");
  const vm = runtimeForPost(job, correlationId);
  const { stopped, alphaLog } = await finishJob(vm, correlationId);
  try {
    if (stopped) await appendSummary(vm, correlationId);
    printLogs(vm, alphaLog);
  } finally {
    try {
      await cleanupSecureRegistry();
    } finally {
      if (stopped) cleanupArtifacts(vm);
    }
  }
  if (stopped) logInfo("POST-JOB HOOK: Completed successfully");
}

async function finishJob(vm: VmJobContext, correlationId: string) {
  try {
    return { stopped: true, alphaLog: await finishAgent(vm, correlationId) };
  } catch (error) {
    logWarning(`Agent stop could not be confirmed; runner is unsafe to reuse: ${error}`);
    return { stopped: false };
  }
}

async function appendSummary(vm: VmJobContext, correlationId: string): Promise<void> {
  if (vm.enterprise && vm.kind !== "windows" && !vm.custom) return;
  logInfo("Fetching security summary...");
  const outcome = await fetchAndAppendSummary({
    correlationId,
    owner: vm.owner,
    environment: summaryEnvironment(vm),
    includeTimeRange: !vm.custom,
  }, Config.hooks.retry).catch(() => null);
  if (outcome?.status === "written") logInfo("Security summary added to job output");
  else logWarning("No agent security summary was available");
}

function summaryEnvironment(vm: VmJobContext): string {
  if (!vm.custom) return "SelfHostedVM";
  return vm.kind === "windows" ? "WindowsGitHubHostedCustomVM" : "GitHubHostedCustomVM";
}

function printLogs(vm: VmJobContext, alphaLog?: string): void {
  if (alphaLog) printLogGroup(alphaLog, AGENT_LOG_GROUP);
  else printFileGroup(vm.files.agentLog, AGENT_LOG_GROUP);
  if ("agentStdout" in vm.files) printFileGroup(vm.files.agentStdout, "[StepSecurity] HardenRunner agent stdout");
}
