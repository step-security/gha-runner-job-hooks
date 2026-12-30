import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

for (const phase of ["pre", "post"] as const) {
  test(`${phase}: standalone Linux and Windows select VM hooks without an opt-in`, () => {
    assert.equal(selected({ phase, platform: "linux" }), "vm");
    assert.equal(selected({ phase, platform: "win32" }), "vm");
    assert.equal(selected({ phase, platform: "linux", mode: "custom-vm" }), "vm");
    assert.equal(selected({ phase, platform: "win32", mode: "custom-vm" }), "vm");
    assert.equal(selected({ phase, platform: "linux", oldFlag: "false" }), "vm");
  });

  test(`${phase}: ARC, CodeBuild and other providers keep their non-VM handlers`, () => {
    assert.equal(selected({ phase, platform: "linux", mode: "k8s" }), "arc");
    assert.equal(selected({ phase, platform: "linux", mode: "vm", kubernetes: "1" }), "arc");
    assert.equal(selected({ phase, platform: "linux", runnerAgent: "actions-runner-controller/1" }), "arc");
    assert.equal(selected({ phase, platform: "linux", codeBuild: "GITHUB" }), "codebuild");
    assert.equal(selected({ phase, platform: "win32", kubernetes: "1" }), undefined);
    assert.equal(selected({ phase, platform: "darwin" }), "macos");
    assert.equal(selected({ phase, platform: "linux", gitlab: "true" }), "gitlab");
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
      STEP_AGENT_VARIANT: "alpha", STEP_AGENT_PERSISTENT: "true",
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

test("inherited Linux persistence selects Bravo and is written to job config", () => {
  const result = spawnSync(process.execPath, ["-e", `
    Object.defineProperty(process, "platform", { value: "linux" });
    const { getVmJobContext, jobConfig } = require(process.argv[1]);
    const vm = getVmJobContext({ customer: "test-org", apiKey: "test-key", serverName: "", persistent: true });
    console.log(JSON.stringify({ kind: vm.kind, persistent: jobConfig(vm, "job-id", null).is_persistent }));
  `, path.join(__dirname, "context.js")], {
    encoding: "utf8",
    env: {
      GITHUB_REPOSITORY: "test-org/widgets", GITHUB_WORKFLOW_REF: "test-org/widgets/.github/workflows/test.yml@refs/heads/main",
      GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "test",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { kind: "bravo", persistent: true });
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
      STEP_AGENT_ROOT_WINDOWS: root + "\\",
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
  oldFlag?: string;
  mode?: string;
  kubernetes?: string;
  runnerAgent?: string;
  codeBuild?: string;
  gitlab?: string;
};

function selected(input: Scenario): string | undefined {
  // Use the actual compiled entrypoint and stub only the platform hook bodies.
  // No system tools, privileged files, or network requests run in the child.
  const entry = path.resolve(__dirname, "..");
  const script = `
    const [entry, phase, platform] = process.argv.slice(1);
    Object.defineProperty(process, 'platform', { value: platform });
    const fs = require('node:fs');
    const existsSync = fs.existsSync;
    fs.existsSync = (file) => file === '/var/run/secrets/kubernetes.io/serviceaccount/token' ? false : existsSync(file);
    const cap = phase === 'pre' ? 'Pre' : 'Post';
    const routes = {
      vm: ['vm/' + phase, 'runVm' + cap + 'JobHook'],
      arc: ['linux/k8s/' + phase, 'runK8s' + cap + 'JobHook'],
      codebuild: ['linux/managed', 'runManaged' + cap + 'Hook'],
      macos: ['macos/' + phase, 'runMacOS' + cap + 'JobHook'],
      gitlab: ['gitlab/' + phase, 'runGitlab' + cap + 'JobHook'],
    };
    for (const [route, [relative, name]] of Object.entries(routes)) {
      const file = require.resolve(entry + '/' + relative + '.js');
      require.cache[file] = { exports: { [name]: async () => console.log('SELECTED:' + route) } };
    }
    require(entry + '/' + phase + '.js');
  `;
  const result = spawnSync(process.execPath, ["-e", script, entry, input.phase, input.platform], {
    encoding: "utf8",
    env: {
      ...(input.mode ? { STEP_HOOK_MODE: input.mode } : {}),
      ...(input.oldFlag ? { STEP_HOOK_V2: input.oldFlag } : {}),
      KUBERNETES_SERVICE_HOST: input.kubernetes || "",
      GITHUB_ACTIONS_RUNNER_EXTRA_USER_AGENT: input.runnerAgent || "",
      CODEBUILD_RUNNER_TYPE: input.codeBuild || "",
      GITLAB_CI: input.gitlab || "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\[StepSecurity\\] ${input.phase} job-hook`));
  return /SELECTED:(\w+)/.exec(result.stdout)?.[1];
}
