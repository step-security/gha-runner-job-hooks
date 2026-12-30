#!/usr/bin/env node

import { runGitlabPostJobHook } from "./gitlab/post";
import { handleFatalError, logWarning } from "./lib/common";
import { githubHookRuntime } from "./lib/github-hook-runtime";
import { detectProvider } from "./lib/provider";
import { runK8sPostJobHook } from "./linux/k8s/post";
import { runManagedPostHook } from "./linux/managed";
import { runMacOSPostJobHook } from "./macos/post";
import { HookVersion } from "./version";
import { runVmPostJobHook } from "./vm/post";

async function main(): Promise<void> {
  console.log("[StepSecurity] post job-hook"); // marker log
  console.log(`[StepSecurity] JobHook version=${HookVersion}`);

  if (detectProvider(process.argv.slice(2)) === "gitlab") {
    await runGitlabPostJobHook();
    return;
  }

  switch (githubHookRuntime()) {
    case "vm":
      return runVmPostJobHook();
    case "arc":
      return runK8sPostJobHook();
    case "codebuild":
      return runManagedPostHook();
    case "macos":
      return runMacOSPostJobHook();
    default:
      logWarning(`Unsupported runner platform or environment: ${process.platform}`);
  }
}

main().catch((error: unknown) => {
  handleFatalError(error);
});
