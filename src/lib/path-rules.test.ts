import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";

import { parseWorkflowPolicyCheckResponse } from "./policy";
import {
  parsePathRulesMode,
  PathRulesWaitOptions,
  waitAfterPolicySignal,
  waitForPathRules,
} from "./path-rules";

const JOB = "job-correlation-id";

function options(timeoutMs = 2000): PathRulesWaitOptions {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "path-rules-"));
  return {
    statusFile: path.join(dir, "path_rules.status"),
    timeoutMs,
    pollIntervalMs: 20,
  };
}

function writeStatus(file: string, status: Record<string, unknown>): void {
  fs.writeFileSync(file, JSON.stringify(status));
}

const applied = {
  correlation_id: JOB,
  hash: "sha256:ab",
  mode_requested: "block",
  mode_effective: "block",
  hosts: 11,
};

test("path_rules_mode: parsed from workflow-check", () => {
  const parse = (body: string) =>
    parseWorkflowPolicyCheckResponse(body).pathRulesMode;
  assert.equal(parse('{"has_policy":true,"path_rules_mode":"block"}'), "block");
  assert.equal(parse('{"has_policy":true,"path_rules_mode":"audit"}'), "audit");
  assert.equal(parse('{"has_policy":true}'), undefined, "older API");
  assert.equal(parse('{"path_rules_mode":"BLOCK"}'), undefined);
  assert.equal(parse('{"path_rules_mode":true}'), undefined);
  assert.equal(parsePathRulesMode(null), undefined);
});

test("no path rules or audit mode: no wait", async () => {
  const o = options();
  const start = Date.now();
  assert.equal(await waitForPathRules(undefined, JOB, o), "skipped");
  assert.equal(await waitForPathRules("audit", JOB, o), "skipped");
  assert.ok(Date.now() - start < 100);
});

test("block: returns as soon as the agent confirms", async () => {
  const o = options();
  writeStatus(o.statusFile, applied);
  assert.equal(await waitForPathRules("block", JOB, o), "applied");
});

test("block: waits for a status written during the wait", async () => {
  const o = options();
  setTimeout(() => writeStatus(o.statusFile, applied), 150);
  const start = Date.now();
  assert.equal(await waitForPathRules("block", JOB, o), "applied");
  const waited = Date.now() - start;
  assert.ok(waited >= 140 && waited < 1000, `waited ${waited}ms`);
});

test("block: a previous job's status does not end the wait", async () => {
  const o = options(300);
  writeStatus(o.statusFile, { ...applied, correlation_id: "previous-job" });
  assert.equal(await waitForPathRules("block", JOB, o), "timeout");
});

test("block: a status without a correlation id is not this job's", async () => {
  const o = options(200);
  const { correlation_id: _omit, ...old } = applied;
  writeStatus(o.statusFile, old);
  assert.equal(await waitForPathRules("block", JOB, o), "timeout");
});

test("block: the agent's error is reported, the job continues", async () => {
  const o = options();
  writeStatus(o.statusFile, {
    correlation_id: JOB,
    mode_requested: "block",
    error: "HTTPS monitoring is not running",
  });
  assert.equal(await waitForPathRules("block", JOB, o), "failed");
});

test("block: a kernel that cannot refuse runs the rules in audit", async () => {
  const o = options();
  writeStatus(o.statusFile, { ...applied, mode_effective: "audit" });
  assert.equal(await waitForPathRules("block", JOB, o), "not_enforced");
});

test("block: no status in time is a timeout, bounded", async () => {
  const o = options(250);
  const start = Date.now();
  assert.equal(await waitForPathRules("block", JOB, o), "timeout");
  const waited = Date.now() - start;
  assert.ok(waited >= 240 && waited < 700, `waited ${waited}ms`);
});

test("block: an unreadable file is waited past, not trusted", async () => {
  const o = options(200);
  fs.writeFileSync(o.statusFile, "{not json");
  assert.equal(await waitForPathRules("block", JOB, o), "timeout");
});

test("after the policy signal, block mode: a confirmation ends the wait without the grace period", async () => {
  const opts = options(2000);
  writeStatus(opts.statusFile, applied);
  const start = Date.now();
  assert.equal(await waitAfterPolicySignal("block", JOB, 1000, opts), "applied");
  assert.ok(Date.now() - start < 500);
});

test("after the policy signal, block mode: a timeout still gets the egress grace period", async () => {
  const opts = options(100);
  const start = Date.now();
  assert.equal(await waitAfterPolicySignal("block", JOB, 600, opts), "timeout");
  assert.ok(Date.now() - start >= 590, `waited ${Date.now() - start}ms`);
});

test("after the policy signal, no block mode: the grace period, then no path-rules wait", async () => {
  const opts = options(2000);
  const start = Date.now();
  assert.equal(await waitAfterPolicySignal(undefined, JOB, 300, opts), "skipped");
  assert.ok(Date.now() - start >= 290);
});
