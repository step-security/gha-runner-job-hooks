import { logInfo, logWarningAnnotation, sleep } from "./common";
import { Config } from "./config";
import { readJsonFile } from "./files";

// In block mode the pre-job hook waits until the agent has applied the policy's
// path rules and written path_rules.status, so the first step does not run
// without them. A timeout or an agent error does not fail the job.

export type PathRulesMode = "block" | "audit";

// not_enforced: the kernel cannot refuse requests, so the agent only reports.
export type PathRulesWaitResult =
  | "applied"
  | "not_enforced"
  | "failed"
  | "timeout"
  | "skipped";

export type PathRulesWaitOptions = {
  statusFile: string;
  timeoutMs: number;
  pollIntervalMs: number;
};

const ANNOTATION_TITLE = "StepSecurity path rules";
// The fixed wait after the pre-job signal that lets the agent apply the egress policy.
const POLICY_GRACE_MS = 3000;

// Audit mode does not wait: nothing is refused there.
export async function waitForPathRules(
  mode: PathRulesMode | undefined,
  correlationId: string,
  options: PathRulesWaitOptions = defaultWaitOptions(),
): Promise<PathRulesWaitResult> {
  if (mode !== "block") {
    if (mode === "audit") {
      logInfo("Path rules are in audit mode; not waiting for them");
    }
    return "skipped";
  }

  logInfo("Path rules are in block mode, waiting for the agent to apply them...");
  const start = Date.now();
  while (true) {
    const status = readStatus(options.statusFile, correlationId);
    if (status) {
      return reportStatus(status);
    }
    const elapsedMs = Date.now() - start;
    if (elapsedMs >= options.timeoutMs) {
      const seconds = Math.round(options.timeoutMs / 1000);
      logWarningAnnotation(
        ANNOTATION_TITLE,
        `The agent did not confirm the path rules within ${seconds}s. The job continues; requests in its first steps may not be checked.`,
      );
      return "timeout";
    }
    await sleep(Math.min(options.pollIntervalMs, options.timeoutMs - elapsedMs));
  }
}

// waitAfterPolicySignal runs after the pre-job signal for a job with a policy.
// The agent applies the egress policy, then the path rules, and only then
// writes path_rules.status. So in block mode a status for this job confirms
// both and no fixed delay is needed; without one (timeout) the job still gets
// the usual grace period for the egress policy, counted from the signal.
export async function waitAfterPolicySignal(
  mode: PathRulesMode | undefined,
  correlationId: string,
  graceMs = POLICY_GRACE_MS,
  options: PathRulesWaitOptions = defaultWaitOptions(),
): Promise<PathRulesWaitResult> {
  if (mode !== "block") {
    await sleep(graceMs);
    return waitForPathRules(mode, correlationId, options);
  }
  const start = Date.now();
  const result = await waitForPathRules(mode, correlationId, options);
  if (result === "timeout") {
    const remainingMs = graceMs - (Date.now() - start);
    if (remainingMs > 0) {
      await sleep(remainingMs);
    }
  }
  return result;
}

export function parsePathRulesMode(value: unknown): PathRulesMode | undefined {
  return value === "block" || value === "audit" ? value : undefined;
}

type PathRulesStatus = {
  correlationId: string;
  hash: string;
  modeEffective: string;
  hosts: number;
  error: string;
};

function defaultWaitOptions(): PathRulesWaitOptions {
  return {
    statusFile: Config.linux.files.pathRulesStatus,
    timeoutMs: Config.hooks.pathRules.waitTimeoutMs,
    pollIntervalMs: Config.hooks.pathRules.pollIntervalMs,
  };
}

// readStatus returns the status the agent wrote for this job, or null when
// there is none yet. A status of another job (a stale file) is ignored.
function readStatus(
  statusFile: string,
  correlationId: string,
): PathRulesStatus | null {
  const raw = readJsonFile(statusFile);
  if (!raw) {
    return null;
  }
  const status: PathRulesStatus = {
    correlationId: stringField(raw.correlation_id),
    hash: stringField(raw.hash),
    modeEffective: stringField(raw.mode_effective),
    hosts: typeof raw.hosts === "number" ? raw.hosts : 0,
    error: stringField(raw.error),
  };
  return status.correlationId === correlationId ? status : null;
}

function reportStatus(status: PathRulesStatus): PathRulesWaitResult {
  if (status.error) {
    logWarningAnnotation(
      ANNOTATION_TITLE,
      `Path rules were not applied: ${status.error}. The job runs without them.`,
    );
    return "failed";
  }
  if (status.modeEffective === "block") {
    logInfo(
      `Path rules applied: block mode, ${status.hosts} hosts (${status.hash})`,
    );
    return "applied";
  }
  if (status.modeEffective === "audit") {
    logWarningAnnotation(
      ANNOTATION_TITLE,
      "This runner's kernel cannot refuse requests, so path rules run in audit mode: requests they block are reported, not refused.",
    );
    return "not_enforced";
  }
  logWarningAnnotation(
    ANNOTATION_TITLE,
    "Path rules were not applied. The job runs without them.",
  );
  return "failed";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}
