import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

for (const phase of ["pre", "post"] as const) {
  test(`${phase}: shared entry point uses the operator's VM v2 flag`, () => {
    assert.equal(selected({ phase, platform: "linux" }), "linux");
    assert.equal(selected({ phase, platform: "linux", enabled: "true" }), "vm");
    assert.equal(selected({ phase, platform: "win32", enabled: "true", mode: "custom-vm" }), "vm");
    assert.equal(selected({ phase, platform: "linux", enabled: "true", mode: "k8s" }), "linux");
    assert.equal(selected({ phase, platform: "linux", enabled: "true", kubernetes: "1" }), "linux");
    assert.equal(selected({ phase, platform: "darwin", enabled: "true" }), "macos");
    assert.equal(selected({ phase, platform: "linux", enabled: "true", gitlab: "true" }), "gitlab");
  });
}

test("persistent Alpha is selected and configured from the runner environment", () => {
  const result = spawnSync(process.execPath, ["-e", `
    Object.defineProperty(process, "platform", { value: "linux" });
    const { getVmJobContext, jobConfig } = require(process.argv[1]);
    const vm = getVmJobContext();
    console.log(JSON.stringify({ kind: vm.kind, root: vm.root, config: vm.config, persistent: jobConfig(vm, "job-id", null).is_persistent }));
  `, path.join(__dirname, "context.js")], {
    encoding: "utf8",
    env: {
      STEP_HOOK_V2: "true", STEP_AGENT_VARIANT: "alpha", STEP_AGENT_PERSISTENT: "true",
      STEP_AGENT_ROOT: "/opt/step-security/agent/",
      GITHUB_REPOSITORY: "test-org/widgets", GITHUB_WORKFLOW_REF: "test-org/widgets/.github/workflows/test.yml@refs/heads/main",
      GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "test",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    kind: "alpha", root: "/opt/step-security/agent", config: "/opt/step-security/agent/agent.json", persistent: true,
  });
});

test("Windows custom root changes the install paths, not the released agent's runtime paths", () => {
  const root = "D:\\Step Security\\Agent";
  const result = spawnSync(process.execPath, ["-e", `
    Object.defineProperty(process, "platform", { value: "win32" });
    Object.defineProperty(process, "arch", { value: "x64" });
    const { Config } = require(process.argv[2]);
    const { getVmJobContext } = require(process.argv[1]);
    const vm = getVmJobContext();
    console.log(JSON.stringify({ install: vm.root, binary: vm.files.agentBinary, config: vm.config,
      state: vm.state, status: vm.files.agentStatus, done: vm.files.agentDone, log: vm.files.agentLog,
      legacyStatus: Config.windows.files.agentStatus }));
  `, path.join(__dirname, "context.js"), path.join(__dirname, "../lib/config.js")], {
    encoding: "utf8",
    env: {
      STEP_HOOK_V2: "true", STEP_AGENT_ROOT_WINDOWS: root + "\\",
      GITHUB_REPOSITORY: "test-org/widgets", GITHUB_WORKFLOW_REF: "test-org/widgets/.github/workflows/test.yml@refs/heads/main",
      GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "test",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    install: root, binary: root + "\\agent.exe", config: root + "\\config.json", state: root + "\\.step-vm-runtime",
    status: "C:\\agent\\agent.status", done: "C:\\agent\\done.json", log: "C:\\agent\\agent.log",
    legacyStatus: root + "\\\\agent.status",
  });
});

type Scenario = {
  phase: "pre" | "post";
  platform: string;
  enabled?: string;
  mode?: string;
  kubernetes?: string;
  gitlab?: string;
};

function selected(input: Scenario): string | undefined {
  // Use the actual compiled entrypoint and stub only the platform hook bodies.
  // No system tools, privileged files, or network requests run in the child.
  const entry = path.resolve(__dirname, "..");
  const script = `
    const [entry, phase, platform] = process.argv.slice(1);
    Object.defineProperty(process, 'platform', { value: platform });
    const methods = {
      vm: 'runVm', linux: 'runLinux', windows: 'runWindows', macos: 'runMacOS', gitlab: 'runGitlab',
    };
    const suffix = phase === 'pre' ? 'PreJobHook' : 'PostJobHook';
    for (const [folder, method] of Object.entries(methods)) {
      const file = require.resolve(entry + '/' + folder + '/' + phase + '.js');
      require.cache[file] = { exports: { [method + suffix]: async () => console.log('SELECTED:' + folder) } };
    }
    require(entry + '/' + phase + '.js');
  `;
  const result = spawnSync(process.execPath, ["-e", script, entry, input.phase, input.platform], {
    encoding: "utf8",
    env: {
      STEP_HOOK_MODE: input.mode || "vm",
      STEP_HOOK_V2: input.enabled || "",
      KUBERNETES_SERVICE_HOST: input.kubernetes || "",
      GITLAB_CI: input.gitlab || "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\[StepSecurity\\] ${input.phase} job-hook`));
  return /SELECTED:(\w+)/.exec(result.stdout)?.[1];
}
