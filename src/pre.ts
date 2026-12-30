#!/usr/bin/env node

import { runGitlabPreJobHook } from "./gitlab/pre";
import { handleFatalError, logWarning } from "./lib/common";
import { githubHookRuntime } from "./lib/github-hook-runtime";
import { detectProvider } from "./lib/provider";
import { runK8sPreJobHook } from "./linux/k8s/pre";
import { runManagedPreHook } from "./linux/managed";
import { runMacOSPreJobHook } from "./macos/pre";
import { HookVersion } from "./version";
import { runVmPreJobHook } from "./vm/pre";

async function main(): Promise<void> {
  console.log("[StepSecurity] pre job-hook"); // marker log
  console.log(`[StepSecurity] JobHook version=${HookVersion}`);

  const argv = process.argv.slice(2);
  if (detectProvider(argv) === "gitlab") {
    await runGitlabPreJobHook(argv);
    return;
  }

  switch (githubHookRuntime()) {
    case "vm":
      return runVmPreJobHook();
    case "arc":
      return runK8sPreJobHook();
    case "codebuild":
      return runManagedPreHook();
    case "macos":
      return runMacOSPreJobHook();
    default:
      logWarning(`Unsupported runner platform or environment: ${process.platform}`);
  }
}

main().catch((error: unknown) => {
  handleFatalError(error);
});
