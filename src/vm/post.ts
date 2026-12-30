import { logInfo, logWarning } from "../lib/common";
import { Config } from "../lib/config";
import { AGENT_LOG_GROUP, printFileGroup, printLogGroup } from "../lib/files";
import { cleanupSecureRegistry } from "../lib/secure-registry";
import { fetchAndAppendSummary } from "../lib/summary";
import { cleanupArtifacts, openRoot, readJobCorrelation } from "./artifacts";
import { getVmJobContext, type VmJobContext } from "./context";
import { finishAgent, runtimeForPost } from "./runtime";
import { resolveVmRunnerSettings } from "./identity";

export async function runVmPostJobHook(): Promise<void> {
  const job = getVmJobContext(resolveVmRunnerSettings(false));
  if (!openRoot(job, false)) return;
  const correlationId = readJobCorrelation(job);
  if (!correlationId) return;

  logInfo("POST-JOB HOOK: Finalizing job monitoring...");
  const { vm, stopAfterJob } = runtimeForPost(job, correlationId);
  const { finalized, stopped, alphaLog } = await finishAgent(vm, correlationId, stopAfterJob);
  try {
    if (finalized || stopped) await appendSummary(vm, correlationId);
    printLogs(vm, alphaLog);
  } finally {
    try {
      await cleanupSecureRegistry();
    } finally {
      if (stopped) cleanupArtifacts(vm);
    }
  }
  if (stopped || (!stopAfterJob && finalized)) logInfo("POST-JOB HOOK: Completed successfully");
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
