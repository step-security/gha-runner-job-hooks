import { randomUUID } from "node:crypto";
import { logInfo, logWarning } from "../lib/common";
import { Config } from "../lib/config";
import { AGENT_LOG_GROUP, printFileGroup } from "../lib/files";
import { fetchPolicyStoreConfig, handleBlockedRunPolicyEvaluation, type PolicyStoreConfig } from "../lib/policy";
import { cleanupSecureRegistry, setupSecureRegistry } from "../lib/secure-registry";
import { cleanupArtifacts, openRoot, writeJobFile } from "./artifacts";
import { jobConfig, getVmJobContext, type VmJobContext } from "./context";
import { discardCandidate, installRelease, prepareRelease, type Candidate } from "./release";
import { reconcileRuntime, startAgent } from "./runtime";

export async function runVmPreJobHook(): Promise<void> {
  try {
    const vm = getVmJobContext();
    const release = await stageAgent(vm);
    try {
      const correlationId = randomUUID();
      logCorrelation(vm, correlationId);
      const policy = await checkPolicy(vm, correlationId, release.candidate);

      const artifactsCleared = release.rootOpened && await reconcileRuntime(vm);
      if (release.error) throw release.error;

      await installRelease(vm, release.candidate);
      // If there was no v2 runtime, legacy shutdown is handled by installRelease.
      if (!artifactsCleared) cleanupArtifacts(vm);
      await cleanupSecureRegistry().catch(() => logWarning("Could not reconcile prior secure-registry state"));
      await configureAndStartAgent(vm, correlationId, policy);
      await setupSecureRegistry({
        enabled: policy?.secureRegistryEnabled === true, correlationId, apiKey: Config.agent.apiKey,
      });

      logInfo("PRE-JOB HOOK: completed successfully");
    } finally {
      discardCandidate(release.candidate);
    }
  } catch (error) {
    logWarning("Pre-job hook did not complete; workflow will continue");
    throw error; // the shared hook entry point preserves the fail-open exit
  }
}

function logCorrelation(vm: VmJobContext, correlationId: string): void {
  const marker = vm.custom ? "Step Security Job Correlation ID" : "Generated job correlationId for self-hosted agent";
  logInfo(`${marker}: ${correlationId}`);
}

async function stageAgent(vm: VmJobContext) {
  let rootOpened = false;
  try {
    const missing: string[] = [];
    if (!Config.agent.customer.trim()) missing.push("STEP_CUSTOMER");
    if (!Config.agent.apiKey.trim()) missing.push("STEP_API_KEY");
    if (missing.length) throw new Error(`Hook settings are missing: ${missing.join(", ")}`);
    rootOpened = openRoot(vm, true);
    return { rootOpened, candidate: await prepareRelease(vm) };
  } catch (error) {
    // A preparation failure must not prevent a workflow block check when a key is available.
    return { rootOpened, candidate: null, error };
  }
}

async function checkPolicy(vm: VmJobContext, correlationId: string, candidate: Candidate) {
  if (!Config.agent.apiKey.trim()) return null;
  logInfo("PRE-JOB HOOK: Checking for policy from policy store...");
  const result = await fetchPolicyStoreConfig({
    owner: vm.owner, repo: vm.ctx.repo, workflow: vm.ctx.workflow,
    runId: vm.ctx.runId, runAttempt: vm.attempt, correlationId, apiKey: Config.agent.apiKey,
  }).catch(() => ({ status: "error", runPolicyEvaluation: null } as const));

  // The block handler exits the process, so discard the candidate first.
  if (result.runPolicyEvaluation?.conclusion === "block") discardCandidate(candidate);
  handleBlockedRunPolicyEvaluation(result.runPolicyEvaluation);

  if (result.status === "found") {
    logInfo(`Policy found: ${result.config.policyName}`);
    return result.config;
  }
  if (result.status === "error") logWarning("Policy Store unavailable; using audit mode");
  else logInfo("No policy configured from Policy Store");
  return null;
}

async function configureAndStartAgent(vm: VmJobContext, correlationId: string, policy: PolicyStoreConfig | null): Promise<void> {
  try {
    writeJobFile(vm.config, jobConfig(vm, correlationId, policy));
    logInfo(`Starting ${vm.kind} agent...`);
    await startAgent(vm, correlationId);
    logInfo("Agent initialized successfully");
  } catch (error) {
    try {
      printFileGroup(vm.files.agentLog, AGENT_LOG_GROUP);
    } finally {
      await cleanupFailedStart(vm);
    }
    throw error;
  }
}

async function cleanupFailedStart(vm: VmJobContext): Promise<void> {
  try {
    if (!(await reconcileRuntime(vm))) cleanupArtifacts(vm);
  } catch (error) {
    logWarning(`Agent cleanup could not be confirmed; runner is unsafe to reuse: ${error}`);
  }
}
