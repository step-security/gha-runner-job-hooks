import * as fs from "node:fs";
import { logInfo, logWarning, waitForCondition, waitForFile } from "../lib/common";
import { Config } from "../lib/config";
import type { Kind, VmJobContext } from "./context";
import { cleanupArtifacts, readLogTail, readRuntime, writeJobFile, type Runtime } from "./artifacts";
import { linuxRunning, signalLinuxJobEnd, startLinux, stopLinux } from "../linux/v2";
import { signalWindowsJobEnd, startWindows, stopWindows, windowsRunning } from "../windows/v2";

export async function startAgent(vm: VmJobContext, correlationId: string): Promise<void> {
  const runtime: Runtime = {
    kind: vm.kind, custom: vm.custom, tag: runtimeTag(correlationId),
    ...(vm.kind !== "windows" ? { persistent: Config.agent.persistent } : {}),
  };
  writeJobFile(vm.state, runtime);
  if (vm.kind === "windows") startWindows(vm);
  else await startLinux(vm, runtime.tag);

  if (!(await waitForFile(vm.files.agentStatus, 30, 1000)) || !running(vm, runtime.tag)) {
    throw new Error("Agent did not become ready");
  }
}

export function runtimeForPost(vm: VmJobContext, correlationId: string) {
  const runtime = readRuntime(vm);
  if (!runtime || runtime.tag !== runtimeTag(correlationId)) {
    throw new Error("No matching hook-owned agent runtime");
  }
  // Older records do not specify persistence; retain the original stop behavior.
  return { vm: applyRuntime(vm, runtime), stopAfterJob: runtime.kind === "windows" || runtime.persistent !== false };
}

export async function finishAgent(vm: VmJobContext, correlationId: string, stopAfterJob: boolean) {
  const tag = runtimeTag(correlationId);
  let finalized = false;
  let alphaLog: string | undefined;
  try {
    finalized = await acknowledgeJobEnd(vm, correlationId, tag, stopAfterJob);
  } catch (error) {
    logWarning(`Agent finalization signal or wait failed: ${error}`);
  }

  // Alpha can truncate agent.log shortly after its acknowledgment.
  if (vm.kind === "alpha" && fs.existsSync(vm.files.agentLog)) {
    try {
      alphaLog = readLogTail(vm.files.agentLog);
    } catch (error) {
      logWarning(`Could not capture Alpha agent log: ${error}`);
    }
  }

  if (!stopAfterJob) {
    logInfo("Leaving nonpersistent Linux agent running for VM teardown");
    return { finalized, stopped: false, alphaLog };
  }

  try {
    logInfo("Stopping agent...");
    await stop(vm, tag);
    return { finalized, stopped: true, alphaLog };
  } catch (error) {
    logWarning(`Agent stop could not be confirmed; runner is unsafe to reuse: ${error}`);
    return { finalized, stopped: false, alphaLog };
  }
}

// True if a recorded runtime was reconciled and its artifacts were removed.
export async function reconcileRuntime(vm: VmJobContext): Promise<boolean> {
  const runtime = readRuntime(vm);
  if (!runtime) return false;
  const previous = applyRuntime(vm, runtime);
  await stop(previous, runtime.tag);
  cleanupArtifacts(previous);
  return true;
}

export function completionSignal(kind: Kind, hostedOrEnterprise: boolean, stopAfterJob = true) {
  if (kind === "bravo") return stopAfterJob ? "stop" : "marker";
  if (kind === "windows") return "query-user";
  return hostedOrEnterprise ? "post-event" : "marker";
}

async function acknowledgeJobEnd(
  vm: VmJobContext, correlationId: string, tag: string, stopAfterJob: boolean,
): Promise<boolean> {
  const signal = completionSignal(vm.kind, vm.enterprise || vm.custom, stopAfterJob);
  if (signal === "stop") return false;

  // Pre cleared the done file. Reuse the acknowledgment on a post retry.
  const acknowledged = () => hasAck(vm, signal, correlationId);
  if (acknowledged()) return true;
  if (!running(vm, tag)) return false;

  logInfo("Signaling job completion to agent...");
  if (signal === "query-user") signalWindowsJobEnd();
  else signalLinuxJobEnd(vm, signal === "post-event");
  logInfo("Waiting for agent to finalize monitoring data...");
  const ack = await waitForCondition(acknowledged, 10);
  if (ack.matched) logInfo("Agent finalization complete");
  else logWarning("Timed out waiting for agent finalization");
  return ack.matched;
}

function hasAck(vm: VmJobContext, signal: string, correlationId: string): boolean {
  if (signal !== "marker") return fs.existsSync(vm.files.agentDone);
  try {
    return fs.readFileSync(vm.files.agentDone, "utf8").trim() === correlationId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function runtimeTag(correlationId: string): string {
  return `step-vm-v2-${correlationId}`;
}

function applyRuntime(vm: VmJobContext, runtime: Runtime): VmJobContext {
  if ((runtime.kind === "windows") !== (vm.kind === "windows")) {
    throw new Error("Incompatible VM runtime");
  }
  return { ...vm, kind: runtime.kind, custom: runtime.custom };
}

function running(vm: VmJobContext, tag: string): boolean {
  return vm.kind === "windows" ? windowsRunning(vm) : linuxRunning(vm, tag);
}

async function stop(vm: VmJobContext, tag: string): Promise<void> {
  if (vm.kind === "windows") await stopWindows(vm);
  else await stopLinux(vm, tag);
}
