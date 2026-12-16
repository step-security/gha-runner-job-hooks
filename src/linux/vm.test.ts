import { strict as assert } from "assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

test("on target lookup failure, the configured Linux service determines readiness", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "step-vm-test-"));
  const agentRoot = path.join(root, "agent-root");
  const serviceBinary = path.join(root, "custom-agent-path");
  fs.mkdirSync(agentRoot);
  fs.writeFileSync(serviceBinary, "existing agent");
  fs.writeFileSync(path.join(agentRoot, "agent.json"), '{"api_key":"test-key"}');

  const env = {
    STEP_AGENT_ROOT: agentRoot,
    STEP_AGENT_AUTO_UPDATE: "true",
    STEP_API: "https://example.test/v1",
    GITHUB_REPOSITORY: "example-org/widgets",
    GITHUB_SERVER_URL: "https://github.com",
  };
  const previous = Object.entries(env).map(([key, value]) => {
    const old = process.env[key];
    process.env[key] = value;
    return [key, old] as const;
  });
  t.after(() => {
    for (const [key, old] of previous) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const common = await import("../lib/common");
  const policy = await import("../lib/policy");
  const service = await import("./service");
  const { runPersistentPreHook } = await import("./vm");

  t.mock.method(policy, "fetchWorkflowPolicyCheck", async () => ({
    hasPolicy: false,
    secureRegistryEnabled: false,
    runPolicyEvaluation: null,
  }));
  const target = t.mock.method(common, "getWithRetry", async () => ({
    statusCode: 503,
    body: "",
  }));
  t.mock.method(common, "waitForCondition", async (predicate: () => boolean) => ({
    matched: predicate(),
    attempts: 1,
  }));
  const stopWorker = t.mock.method(common, "terminateRunnerWorker", () => {});
  const exit = t.mock.method(process, "exit", () => {
    throw new Error("Worker stopped");
  });
  const status = path.join(agentRoot, "agent.status");
  let serviceStatus = "Initialized";
  const restart = t.mock.method(service, "restartAgentService", () => {
    assert.ok(fs.existsSync(serviceBinary));
    fs.writeFileSync(status, serviceStatus);
  });

  assert.equal(fs.existsSync(path.join(agentRoot, "agent")), false);
  await runPersistentPreHook();
  assert.equal(target.mock.callCount(), 1);
  assert.equal(restart.mock.callCount(), 1);
  assert.equal(stopWorker.mock.callCount(), 0);
  assert.equal(exit.mock.callCount(), 0);

  serviceStatus = "Error reading config file";
  await assert.rejects(runPersistentPreHook(), /Worker stopped/);
  assert.equal(target.mock.callCount(), 2);
  assert.equal(restart.mock.callCount(), 2);
  assert.equal(stopWorker.mock.callCount(), 1);
  assert.equal(exit.mock.callCount(), 1);
});
