import { logErrorAnnotation, logWarning } from "../lib/common";
import { Config } from "../lib/config";
import { getScopedOwner } from "../lib/github-context";
import { WorkflowPolicyCheckResult } from "../lib/policy";

// Null when the owner cannot be resolved on GHES or data residency.
export function resolveWindowsScopedOwner(owner: string): string | null {
  try {
    return getScopedOwner(
      owner,
      Config.agent.customer,
      Config.agent.serverName,
    );
  } catch (error) {
    logWarning(error instanceof Error ? error.message : String(error));
    logErrorAnnotation(
      "StepSecurity job hook configuration",
      "STEP_CUSTOMER and STEP_SERVER_NAME must be set on the runner for GitHub Enterprise Server and data residency. Policy Store was not consulted for this job.",
    );
    return null;
  }
}

export const NO_POLICY: WorkflowPolicyCheckResult = {
  hasPolicy: false,
  shouldSleep: false,
  secureRegistryEnabled: false,
  runPolicyEvaluation: null,
};
