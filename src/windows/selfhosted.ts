import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";

import { logInfo, waitForFile } from "../lib/common";
import { Config } from "../lib/config";
import {
  AGENT_LOG_GROUP,
  printFileGroup,
  removeFileIfExists,
  removeStaleFiles,
} from "../lib/files";
import { readAgentApiKey } from "../lib/agent-json";
import { getGithubRunContext } from "../lib/github-context";
import { emitWindowsMarker } from "../lib/markers";
import {
  NO_POLICY,
  prejobPolicySignal,
  resolveWindowsScopedOwner,
} from "./scope";
import {
  fetchWorkflowPolicyCheck,
  handleBlockedRunPolicyEvaluation,
} from "../lib/policy";
import {
  cleanupSecureRegistry,
  setupSecureRegistry,
} from "../lib/secure-registry";
import { fetchAndAppendSummary } from "../lib/summary";
import { stopJobForAgentUpdate } from "../lib/target-version";
import { updateWindowsAgentBeforeJob, windowsAgentAutoUpdateEnabled } from "./auto-update";

const READY_TIMEOUT_SECONDS = 60;

export async function runSelfHostedPreHook(): Promise<void> {
  const ctx = getGithubRunContext();

  logInfo("PRE-JOB HOOK: Checking for policy from Policy Store...");

  // A prior job's ready-file may not have been cleaned up if that job's
  // enforcement timed out (see below) — sweep it now since its correlation
  // ID will never be looked up again.
  removeStaleFiles(Config.windows.root, "prejob_policy_ready_", ".json");

  const correlationId = randomUUID();

  const scopedOwner = resolveWindowsScopedOwner(ctx.owner);
  const { hasPolicy, secureRegistryEnabled, runPolicyEvaluation } =
    scopedOwner === null
      ? NO_POLICY
      : await fetchWorkflowPolicyCheck(
          {
            owner: scopedOwner,
            repo: ctx.repo,
            workflow: ctx.workflow,
            runId: ctx.runId,
            correlationId,
          },
          // Invoke-RestMethod -TimeoutSec 5 (no retry)
          { timeoutMs: 5000, maxAttempts: 1, retryDelayMs: 1000 },
          { windowsErrorStyle: true },
        );

  handleBlockedRunPolicyEvaluation(runPolicyEvaluation);

  logInfo(
    `Generated job correlationId for self-hosted agent: ${correlationId}`,
  );
  writeJobCorrelationId(correlationId);

  const marker = prejobPolicySignal(
    scopedOwner ?? ctx.owner,
    ctx.repo,
    ctx.workflow,
    ctx.runId,
    correlationId,
  );
  const readyFile = Config.windows.files.ready(correlationId);
  const signalAndWait = async () => {
    removeFileIfExists(readyFile);
    emitWindowsMarker(marker);
    const ready = await waitForFile(readyFile, READY_TIMEOUT_SECONDS, 1000);
    if (ready) removeFileIfExists(readyFile);
    return ready;
  };

  const updated = await updateWindowsAgentBeforeJob(
    ctx.owner,
    readAgentApiKey(Config.windows.files.agentConfig),
    "service-running",
    signalAndWait,
  );
  // A successful update already acknowledged the marker. After rollback,
  // send it again so the restored agent can handle this job.
  const enforced = updated || (await signalAndWait());
  if (!enforced && windowsAgentAutoUpdateEnabled()) {
    stopJobForAgentUpdate("the configured agent service did not acknowledge the job");
  }

  if (hasPolicy) {
    logInfo("Policy found, applying policy...");
    if (enforced) {
      logInfo("policy enforced successfully");
    } else {
      logInfo(
        `WARNING: Block mode policy enforcement timed out after ${READY_TIMEOUT_SECONDS}s; continuing`,
      );
    }
  } else {
    logInfo("No policy configured from Policy Store");
  }

  await setupSecureRegistry({
    enabled: secureRegistryEnabled,
    correlationId,
    apiKey: readAgentApiKey(Config.windows.files.agentConfig),
  });

  logInfo("PRE-JOB HOOK: Completed successfully");
}

export async function runSelfHostedPostHook(): Promise<void> {
  logInfo("POST-JOB HOOK: Signalling agent to clean up...");

  removeStaleFiles(Config.windows.root, "postjob_cleanup_done_", ".json");

  const nonce = randomUUID();
  const completionFile = Config.windows.files.cleanupDone(nonce);

  emitWindowsMarker(`step_cleanup_postjob_${nonce}`);

  const done = await waitForFile(completionFile, READY_TIMEOUT_SECONDS, 1000);
  if (done) {
    removeFileIfExists(completionFile);
    logInfo("POST-JOB HOOK: Cleanup completed successfully");
  } else {
    logInfo(
      `POST-JOB HOOK: Cleanup timed out after ${READY_TIMEOUT_SECONDS}s; continuing`,
    );
  }

  const correlationId = readJobCorrelationId();
  const scopedOwner = correlationId
    ? resolveWindowsScopedOwner(getGithubRunContext().owner)
    : null;
  if (correlationId && scopedOwner !== null) {
    const outcome = await fetchAndAppendSummary(
      {
        correlationId,
        environment: "SelfHostedVM",
        includeTimeRange: true,
        owner: scopedOwner,
      },
      Config.hooks.retry,
    );
    logInfo(
      outcome.status === "written"
        ? "Summary added to job output"
        : `No summary added (HTTP ${outcome.httpStatus || ""})`,
    );
  }

  await cleanupSecureRegistry();

  printFileGroup(Config.windows.files.agentLog, AGENT_LOG_GROUP);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const JOB_FILE = ".stepsecurity-job";

function writeJobCorrelationId(correlationId: string): void {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) {
    return;
  }
  try {
    fs.writeFileSync(path.join(runnerTemp, JOB_FILE), correlationId, "utf8");
  } catch {
    // Best effort.
  }
}

function readJobCorrelationId(): string {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) {
    return "";
  }
  try {
    const value = fs
      .readFileSync(path.join(runnerTemp, JOB_FILE), "utf8")
      .trim();
    return /^[0-9a-f-]{36}$/i.test(value) ? value : "";
  } catch {
    return "";
  }
}
