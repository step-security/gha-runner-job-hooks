import * as fs from "fs";
import * as os from "os";
import { randomUUID } from "crypto";

import {
  logInfo,
  requireEchoCommand,
  sleep,
  waitForFile,
} from "../lib/common";
import { Config } from "../lib/config";
import { toBase64Utf8 } from "../lib/encoding";
import {
  fillAgentPlaceholders,
  readAgentApiKey,
  readCorrelationId,
} from "../lib/agent-json";
import { AGENT_LOG_GROUP, printFileGroup, printFileRaw, removeFileIfExists } from "../lib/files";
import { getGithubRunContext } from "../lib/github-context";
import { emitLinuxMarker } from "../lib/markers";
import {
  fetchWorkflowPolicyCheck,
  handleBlockedRunPolicyEvaluation,
} from "../lib/policy";
import { fetchAndAppendSummary, SummaryOutcome } from "../lib/summary";
import { stopJobForAgentUpdate } from "../lib/target-version";
import { restartAgentService, startAgentService, stopAgentService, writePostEvent } from "./service";
import {
  cleanupLinuxAgentUpdate,
  linuxAgentAutoUpdateEnabled,
  rollbackLinuxAgentUpdate,
  updatePreinstalledLinuxAgent,
  waitForLinuxAgentReady,
} from "./auto-update";

// ---------------------------------------------------------------------------
// Linux GitHub-hosted custom-VM hooks. The agent is baked into a custom image
// with agent.json placeholders (is_github_hosted: true); the pre-hook fills in
// the job context, starts the service, and applies policy, while the post-hook
// signals completion via post_event.json and publishes the job summary.
// ---------------------------------------------------------------------------

export async function runCustomVmPreHook(): Promise<void> {
  const ctx = getGithubRunContext();

  const correlationId = randomUUID();

  // Fill the agent.json placeholders baked into the custom image, then start
  // the agent service on demand for this job.
  fillAgentPlaceholders(Config.linux.files.agentJson, {
    correlationId,
    repo: ctx.githubRepository,
    runId: ctx.runId,
  });

  const agentUpdate = await updatePreinstalledLinuxAgent(
    "default",
    ctx.owner,
    readAgentApiKey(Config.linux.files.agentJson),
    stopAgentService,
  );

  logInfo("Starting agent service...");
  const autoUpdate = linuxAgentAutoUpdateEnabled();
  if (autoUpdate) {
    removeFileIfExists(Config.linux.files.agentStatus);
    restartAgentService();
  } else {
    startAgentService();
  }

  logInfo("Waiting for agent to initialize...");
  const initialized = autoUpdate
    ? await waitForLinuxAgentReady(30, 300)
    : await waitForFile(Config.linux.files.agentStatus, 30, 300);
  if (initialized) {
    logInfo("Agent initialized successfully");
    printFileRaw(Config.linux.files.agentStatus);
    cleanupLinuxAgentUpdate(agentUpdate);
  } else {
    logInfo("WARNING: Agent initialization timed out");
    if (fs.existsSync(Config.linux.files.agentLog)) {
      logInfo("Agent log:");
      printFileRaw(Config.linux.files.agentLog);
    }
    if (autoUpdate && !(await rollbackLinuxAgentUpdate(
      agentUpdate,
      stopAgentService,
      startAgentService,
      () => waitForLinuxAgentReady(30, 300),
    ))) {
      stopJobForAgentUpdate("the configured agent service did not initialize");
    }
  }

  logInfo("PRE-JOB HOOK: Checking for policy from Policy Store...");
  const { hasPolicy, runPolicyEvaluation } = await fetchWorkflowPolicyCheck(
    {
      owner: ctx.owner,
      repo: ctx.repo,
      workflow: ctx.workflow,
      runId: ctx.runId,
      correlationId: ctx.runnerName,
    },
    Config.hooks.retry,
  );

  handleBlockedRunPolicyEvaluation(runPolicyEvaluation);
  logInfo(`Step Security Job Correlation ID: ${correlationId}`);

  const echoCommand = requireEchoCommand();
  logInfo(`echo command: ${echoCommand}`);

  if (hasPolicy) {
    logInfo("Policy found, applying policy...");
    const encoded = toBase64Utf8(
      `${ctx.githubRepository}/${ctx.workflow}/${ctx.runId}`,
    );
    emitLinuxMarker(echoCommand, `step_policy_prejob_${encoded}`);
    await sleep(3000);
  } else {
    logInfo("No policy configured from Policy Store");
  }

  logInfo("PRE-JOB HOOK: Completed successfully");
}

export async function runCustomVmPostHook(): Promise<void> {
  const ctx = getGithubRunContext();

  let correlationId = readCorrelationId(Config.linux.files.agentJson);
  if (!correlationId) {
    logInfo("WARNING: Could not read correlation ID from agent.json");
    correlationId = os.hostname();
  }

  logInfo("POST-JOB HOOK: Finalizing job monitoring...");

  logInfo("Signaling job completion to agent...");
  writePostEvent();
  logInfo("Post event signal sent");

  logInfo("Waiting for agent to finalize monitoring data...");
  const finalized = await waitForFile(Config.linux.files.agentDone, 10, 1000);
  if (finalized) {
    logInfo("Agent finalization complete");
  } else {
    logInfo("WARNING: Timed out waiting for agent finalization");
  }

  printFileGroup(Config.linux.files.agentLog, AGENT_LOG_GROUP);

  logInfo("Fetching security summary...");
  const outcome = await fetchAndAppendSummary(
    {
      correlationId,
      environment: "GitHubHostedCustomVM",
      includeTimeRange: false,
    },
    Config.hooks.retry,
  );
  logSummaryOutcome(outcome);

  logInfo("POST-JOB HOOK: Completed successfully");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function logSummaryOutcome(outcome: SummaryOutcome): void {
  if (outcome.status === "written") {
    logInfo("Security summary added to job output");
    return;
  }

  const code = outcome.httpStatus || "";
  logInfo(`Failed to fetch summary (HTTP ${code}) or no content available`);
}
