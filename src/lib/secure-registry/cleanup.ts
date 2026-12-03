import * as fs from "fs";
import * as path from "path";

import { logInfo, sleep } from "../common";
import { Config } from "../config";
import { appendSummaryMarkdown } from "../summary";
import { fetchRunSummary, revokeSession } from "./session";
import {
  NPMRC_NAME,
  readState,
  removeQuietly,
  removeState,
  secureRegistryDir,
} from "./state";

export type CleanupOptions = {
  env?: NodeJS.ProcessEnv;
  apiBaseUrl?: string;
};

const LOG = "secure-registry:";

// Best effort.
export async function cleanupSecureRegistry(
  options: CleanupOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const runnerTemp = env.RUNNER_TEMP;
  if (!runnerTemp) {
    return;
  }

  const dir = secureRegistryDir(runnerTemp);
  removeQuietly(path.join(dir, NPMRC_NAME));

  const state = readState(dir);
  if (state) {
    const baseUrl = options.apiBaseUrl ?? Config.api.baseUrl;
    try {
      await appendRunSummary(baseUrl, state.token);
    } catch (error) {
      logInfo(`${LOG} could not read the run summary (${errorMessage(error)})`);
    }

    try {
      await revokeSession(baseUrl, state.token, Config.hooks.retry);
    } catch {}
  }

  removeState(dir);
  if (dir !== runnerTemp) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function appendRunSummary(baseUrl: string, token: string): Promise<void> {
  let summary = await fetchRunSummary(baseUrl, token, Config.hooks.retry);
  if ("markdown" in summary && summary.heldCount + summary.blockedCount === 0) {
    await sleep(Config.secureRegistry.summaryRetryDelayMs);
    const second = await fetchRunSummary(baseUrl, token, Config.hooks.retry);
    if ("markdown" in second) {
      summary = second;
    }
  }

  if (!("markdown" in summary)) {
    logInfo(`${LOG} could not read the run summary (HTTP ${summary.status})`);
    return;
  }
  if (summary.markdown) {
    appendSummaryMarkdown(ensureTrailingNewline(summary.markdown));
    logInfo(`${LOG} run summary added to the job summary`);
  }
}

function ensureTrailingNewline(markdown: string): string {
  return markdown.endsWith("\n") ? markdown : `${markdown}\n`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : String(error);
}
