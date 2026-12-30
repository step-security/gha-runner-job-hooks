import { isCodeBuild, isRunningInKubernetes } from "../linux/runtime";
import { Config } from "./config";

// Shared by pre and post after the GitLab provider check.
export function githubHookRuntime() {
  switch (process.platform) {
    case "linux":
      if (Config.hookMode === "k8s" || isRunningInKubernetes()) return "arc";
      return isCodeBuild() ? "codebuild" : "vm";
    case "win32":
      // Windows ARC is not supported; never run a VM lifecycle in its pod.
      return isRunningInKubernetes() ? "unsupported" : "vm";
    case "darwin":
      return "macos";
    default:
      return "unsupported";
  }
}
