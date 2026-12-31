#!/usr/bin/env bash
# Tests for the Buildkite hooks. Run from anywhere:
#   bash buildkite/hooks_test.sh   (or: npm run test:buildkite)
# Each test copies the hooks into a sandbox so hook.conf sits next to them,
# as it does once installed on a host. The agent is simulated by
# files placed under the sandbox's agent directory before (or, in the demo
# groups, shortly after) the hook runs; the hooks poll them.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fails=0
checks=0
box=""
bash_bin="$(command -v bash)"

check() { # check <description> <command...>
  local desc="$1"; shift
  checks=$((checks + 1))
  if "$@"; then echo "ok   - $desc"; else echo "FAIL - $desc"; fails=$((fails + 1)); fi
}

# has <text> <output>: the output holds the text (fixed string)
has() { printf '%s' "$2" | grep -qF -- "$1"; }
# lacks <text> <output>: the output does not hold the text (fixed string)
lacks() { ! printf '%s' "$2" | grep -qF -- "$1"; }

sandbox() {
  box="$(mktemp -d)"
  mkdir -p "$box/hooks" "$box/agent/markers" "$box/agent/status" "$box/elsewhere/markers"
  cp "$here/environment" "$here/pre-exit" "$box/hooks/"
}

# write_conf <line>...: install hook.conf the way root would (job user cannot write it)
write_conf() {
  printf '%s\n' "$@" > "$box/hooks/hook.conf"
  chmod 0444 "$box/hooks/hook.conf"
  chmod 0555 "$box/hooks"
}

cleanup() { chmod -R u+w "$box" 2>/dev/null; rm -rf "$box"; }

# run_hook <hook> [VAR=value]...: source the hook in a clean shell, print its output
run_hook() {
  local hook="$1"; shift
  env -i PATH="$PATH" BUILDKITE_JOB_ID="job-1" BUILDKITE_COMMIT="abc" BUILDKITE_COMMAND_EXIT_STATUS="0" "$@" \
    "$bash_bin" -c "source '$box/hooks/$hook'; echo survived" 2>&1
}

count() { ls "$1" 2>/dev/null | wc -l | tr -d ' '; }
fast="STEPSECURITY_WAIT_ATTEMPTS=1 STEPSECURITY_WAIT_INTERVAL_MS=10 STEPSECURITY_DONE_WAIT_SECONDS=0"

# 1. settings come from hook.conf
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(run_hook environment)"
check "environment: marker written to the agent dir named in hook.conf" test "$(count "$box/agent/markers")" = "1"
cleanup

# 2. the job environment cannot disable the hook
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(run_hook environment STEPSECURITY_HOOK_DISABLED=true)"
check "environment: STEPSECURITY_HOOK_DISABLED from the job env is ignored" test "$(count "$box/agent/markers")" = "1"
out="$(run_hook pre-exit STEPSECURITY_HOOK_DISABLED=true)"
check "pre-exit: STEPSECURITY_HOOK_DISABLED from the job env is ignored" test -f "$box/agent/markers/step_policy_jobend.job-1.json"
cleanup

# 3. the job environment cannot redirect the hook
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(run_hook environment STEPSECURITY_AGENT_DIR="$box/elsewhere")"
check "environment: STEPSECURITY_AGENT_DIR from the job env is ignored" test "$(count "$box/elsewhere/markers")" = "0"
check "environment: marker still goes to the configured dir" test "$(count "$box/agent/markers")" = "1"
cleanup

# 3.1. the job environment cannot change the wait attempts (hook.conf leaves
# them at the default, so a default taken from the job env is caught too)
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_WAIT_INTERVAL_MS=10"
out="$(run_hook environment STEPSECURITY_WAIT_ATTEMPTS=2)"
check "environment: STEPSECURITY_WAIT_ATTEMPTS from the job env is ignored" has "(30 x 10ms)" "$out"
cleanup

# 4. hook.conf can disable the hooks
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_HOOK_DISABLED=true" $fast
out="$(run_hook environment)"
check "environment: disabled through hook.conf" test "$(count "$box/agent/markers")" = "0"
out="$(run_hook pre-exit)"
check "pre-exit: disabled through hook.conf" test "$(count "$box/agent/markers")" = "0"
cleanup

# 5. a hook.conf the job user can write is not trusted. Skipped for root (the
# check is meaningless) and where /home/agent exists: the hook then uses its
# built-in default agent dir and would touch the real agent's files.
if [ "$(id -u)" != "0" ] && [ ! -e /home/agent ]; then
  sandbox
  printf '%s\n' "STEPSECURITY_AGENT_DIR=$box/agent" > "$box/hooks/hook.conf"
  out="$(run_hook environment)"
  check "environment: writable hook.conf is reported" has "the job user can modify it" "$out"
  check "environment: writable hook.conf is not used" test "$(count "$box/agent/markers")" = "0"
  out="$(run_hook pre-exit)"
  check "pre-exit: writable hook.conf is reported" has "the job user can modify it" "$out"
  check "pre-exit: writable hook.conf is not used" test "$(count "$box/agent/markers")" = "0"
  cleanup
else
  echo "skip - writable hook.conf group (root, or /home/agent exists on this host)"
fi

# 6. fail-closed comes from hook.conf only
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_FAIL_CLOSED=true" $fast
out="$(run_hook environment)"; rc=$?
check "environment: fail-closed in hook.conf fails the job" test "$rc" = "1"
check "environment: fail-closed stops the bootstrap shell" lacks survived "$out"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(run_hook environment STEPSECURITY_FAIL_CLOSED=true)"; rc=$?
check "environment: STEPSECURITY_FAIL_CLOSED from the job env is ignored" test "$rc" = "0"
cleanup

# 6b. the job's PATH cannot bypass hook.conf
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(run_hook environment PATH=/nonexistent)"
check "environment: PATH=/nonexistent from the job still finds hook.conf" test -f "$box/agent/markers/step_policy_jobstart.job-1.json"
out="$(run_hook pre-exit PATH=/nonexistent)"
check "pre-exit: PATH=/nonexistent from the job still finds hook.conf" test -f "$box/agent/markers/step_policy_jobend.job-1.json"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_FAIL_CLOSED=true" $fast
out="$(run_hook environment PATH=/nonexistent)"; rc=$?
check "environment: PATH=/nonexistent does not turn fail-closed off" test "$rc" = "1"
check "environment: PATH=/nonexistent, fail-closed still stops the shell" lacks survived "$out"
cleanup

# 6d. commands found on the job's PATH are not used by the hooks
for hook in environment pre-exit; do
  sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
  mkdir -p "$box/jobbin"
  for tool in tr mv awk sleep head sed base64 jq; do
    printf '#!/bin/sh\necho %s >> "%s/jobbin/called"\nexit 0\n' "$tool" "$box" > "$box/jobbin/$tool"
    chmod 0755 "$box/jobbin/$tool"
  done
  out="$(run_hook "$hook" PATH="$box/jobbin:/usr/bin:/bin")"
  case "$hook" in environment) marker=step_policy_jobstart.job-1.json ;; *) marker=step_policy_jobend.job-1.json ;; esac
  check "$hook: commands on the job's PATH are not called" test ! -e "$box/jobbin/called"
  check "$hook: marker written with the job's PATH pointing at fakes" test -f "$box/agent/markers/$marker"
  cleanup
done

# 6c. a host hook running with set -e must survive the fail-open path.
# This guards the common path only: the function's return-1 path ("no marker
# dir and no external echo") cannot be produced in a sandbox.
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(env -i PATH="$PATH" BUILDKITE_JOB_ID="job-1" "$bash_bin" -c "set -e; source '$box/hooks/environment'; echo survived" 2>&1)"; rc=$?
check "environment: sourced under set -e, fail-open path continues" test "$rc" = "0"
check "environment: sourced under set -e, shell reaches the next command" has survived "$out"
cleanup

# 7. the agent log never reaches the build log
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
echo "SECRET-LINE-FROM-ANOTHER-JOB" > "$box/agent/agent.log"
out="$(run_hook environment)"
check "environment: agent.log is not printed on timeout" lacks SECRET-LINE "$out"
cleanup

# 8. pre-exit writes the end marker with the exit status
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(run_hook pre-exit)"
check "pre-exit: end marker carries commit and exit status" grep -q '"commit":"abc","exit_status":"0"' "$box/agent/markers/step_policy_jobend.job-1.json"
cleanup

# 9. the no-jq switch comes from hook.conf only, and the fallback encoder
# still writes valid JSON for a label with a control character (byte 0x01)
jq_bin="$(PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin command -v jq)"
if [ -n "$jq_bin" ]; then
  ctl_label="$(printf 'a\001b')"
  start_marker=step_policy_jobstart.job-1.json
  sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
  out="$(run_hook environment STEPSECURITY_NO_JQ=true BUILDKITE_LABEL="$ctl_label" BUILDKITE_REPO="https://x-access-token:t0ken@github.com/o/r.git")"
  check "environment: STEPSECURITY_NO_JQ from the job env, marker is valid JSON" bash -c '"$1" -e . "$2" >/dev/null 2>&1' _ "$jq_bin" "$box/agent/markers/$start_marker"
  check "environment: STEPSECURITY_NO_JQ from the job env is ignored (jq escaped the label)" grep -qF 'a\u0001b' "$box/agent/markers/$start_marker"
  repo_with_token="https://x-access-token:t0ken@github.com/o/r.git"
  check "environment: jq reads the values from its environment (the repo URL round-trips)" \
    test "$("$jq_bin" -r .env.BUILDKITE_REPO "$box/agent/markers/$start_marker" 2>/dev/null)" = "$repo_with_token"
  check "environment: no variable value goes on jq's command line (names only, via --args)" bash -c '! grep -q -- "--arg " "$1"' _ "$here/environment"
  cleanup
  sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_NO_JQ=true" $fast
  out="$(run_hook environment BUILDKITE_LABEL="$ctl_label")"
  check "environment: STEPSECURITY_NO_JQ in hook.conf, marker is valid JSON" bash -c '"$1" -e . "$2" >/dev/null 2>&1' _ "$jq_bin" "$box/agent/markers/$start_marker"
  check "environment: STEPSECURITY_NO_JQ in hook.conf selects the fallback (control character stripped)" \
    test "$("$jq_bin" -r .env.BUILDKITE_LABEL "$box/agent/markers/$start_marker" 2>/dev/null)" = "ab"
  cleanup
else
  echo "skip - no-jq switch group (jq not found on the hooks' fixed PATH)"
fi

# ---- per-job readiness and done protocol ----
# The agent is simulated by files placed before the hook runs; the hook polls
# them, so a file that exists at the first poll is "the agent answered".

# 10. per-job status: Initialized releases the hook; the legacy file is not needed
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
printf 'Initialized' > "$box/agent/status/job-1.status"
out="$(run_hook environment)"; rc=$?
check "environment: per-job Initialized status releases the hook" has "agent initialized for job job-1" "$out"
check "environment: per-job status, rc 0" test "$rc" = "0"
check "environment: per-job status, the wait names the per-job file" has "waiting for $box/agent/status/job-1.status (1 x 10ms)" "$out"
check "environment: marker is keyed by the job id" test -f "$box/agent/markers/step_policy_jobstart.job-1.json"
check "environment: the hook does not remove the status file (the agent owns it)" test -f "$box/agent/status/job-1.status"
cleanup

# 11. per-job status of another job does not release this hook (no forging by name)
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
printf 'Initialized' > "$box/agent/status/job-2.status"
out="$(run_hook environment)"
check "environment: another job's status file does not release this job" has "did not initialize" "$out"
cleanup

# 12. failure status: printed, fail-open continues, fail-closed fails the job
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
printf 'Failed: endpoint limit reached' > "$box/agent/status/job-1.status"
out="$(run_hook environment)"; rc=$?
check "environment: failure status is printed with its reason" has "agent refused this job: Failed: endpoint limit reached" "$out"
check "environment: failure status, fail-open continues (rc 0)" test "$rc" = "0"
check "environment: failure status, fail-open reaches the next command" has survived "$out"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_FAIL_CLOSED=true" "STEPSECURITY_WAIT_ATTEMPTS=30" "STEPSECURITY_WAIT_INTERVAL_MS=300"
printf 'Failed: endpoint limit reached' > "$box/agent/status/job-1.status"
start_s=$(date +%s)
out="$(run_hook environment)"; rc=$?
check "environment: failure status, fail-closed fails the job (rc 1)" test "$rc" = "1"
check "environment: failure status does not wait for the timeout (30 x 300 ms configured)" test $(( $(date +%s) - start_s )) -lt 5
check "environment: failure status, fail-closed stops the bootstrap shell" lacks survived "$out"
cleanup
# an unexpected status content is a refusal too, never a release (an unreadable file is not tested here)
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
printf 'Initialised' > "$box/agent/status/job-1.status"
out="$(run_hook environment)"
check "environment: a status file that is not exactly Initialized does not release the hook" has "agent refused this job: unexpected status file content: Initialised" "$out"
cleanup

# 12b. the timeout path: status directory present, no answer for this job
# within the (short) configured wait: fail-open by default, fail-closed on request
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_WAIT_ATTEMPTS=3" "STEPSECURITY_WAIT_INTERVAL_MS=10" "STEPSECURITY_DONE_WAIT_SECONDS=0"
out="$(run_hook environment)"; rc=$?
check "environment: no answer within 3 x 10 ms is reported as a timeout" has "agent did not initialize within 30 ms" "$out"
check "environment: timeout, fail-open continues (rc 0) and says so" bash -c 'printf "%s" "$1" | grep -qF "continuing (fail-open)" && [ "$2" = 0 ]' _ "$out" "$rc"
check "environment: timeout, fail-open reaches the next command" has survived "$out"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_FAIL_CLOSED=true" "STEPSECURITY_WAIT_ATTEMPTS=3" "STEPSECURITY_WAIT_INTERVAL_MS=10"
out="$(run_hook environment)"; rc=$?
check "environment: timeout, fail-closed fails the job (rc 1)" test "$rc" = "1"
cleanup

# 12c. no status directory and no legacy file (neither agent release answered):
# the timeout path, fail-open by default
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_WAIT_ATTEMPTS=2" "STEPSECURITY_WAIT_INTERVAL_MS=10"
rmdir "$box/agent/status"
out="$(run_hook environment)"; rc=$?
check "environment: missing status dir and no legacy file is the timeout path, fail-open" bash -c 'printf "%s" "$1" | grep -qF "did not initialize within 20 ms" && [ "$2" = 0 ]' _ "$out" "$rc"
check "environment: missing status dir, the hook did not create it" test ! -e "$box/agent/status"
cleanup

# 13. the previous agent's single files never release the hook,
# with or without a status directory
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_WAIT_ATTEMPTS=2" "STEPSECURITY_WAIT_INTERVAL_MS=10"
rmdir "$box/agent/status"
printf 'Initialized' > "$box/agent/agent.status"
out="$(run_hook environment)"; rc=$?
check "environment: legacy agent.status without status/ is not a readiness (timeout path, fail-open)" bash -c 'printf "%s" "$1" | grep -qF "did not initialize" && [ "$2" = 0 ]' _ "$out" "$rc"
check "environment: the legacy file is never mentioned" lacks "previous agent release" "$out"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=1"
rmdir "$box/agent/status"
printf 'host-run-1' > "$box/agent/done.json"
out="$(run_hook pre-exit)"
check "pre-exit: legacy done.json without status/ is not an acknowledgement" has "not found after 1s (continuing)" "$out"
check "pre-exit: the legacy file is never mentioned" lacks "previous agent release" "$out"
cleanup

# 13e. the start marker names the hook protocol, with and without jq
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
printf 'Initialized' > "$box/agent/status/job-1.status"
out="$(run_hook environment)"
check "environment: the marker carries protocol 2" grep -qF '"protocol":2' "$box/agent/markers/step_policy_jobstart.job-1.json"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_NO_JQ=true" $fast
printf 'Initialized' > "$box/agent/status/job-1.status"
out="$(run_hook environment)"
check "environment: the no-jq marker carries protocol 2" grep -qF '"protocol":2,"env":{' "$box/agent/markers/step_policy_jobstart.job-1.json"
cleanup

# 13b. with the new agent (status directory present) the legacy files of
# another job never release this job
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
printf 'Initialized' > "$box/agent/status/job-A.status"
printf 'Initialized' > "$box/agent/agent.status"
out="$(run_hook environment)"
check "environment: legacy agent.status is ignored while status/ exists (another job's readiness)" has "did not initialize" "$out"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=1"
printf 'run-A' > "$box/agent/done.json"
out="$(run_hook pre-exit)"
check "pre-exit: legacy done.json is ignored while status/ exists (another job's done)" has "$box/agent/status/job-1.done not found after 1s (continuing)" "$out"
check "pre-exit: not found, no agent log block" lacks "StepSecurity agent log" "$out"
cleanup

# 13c. the key is sanitised byte by byte in the C locale and capped at
# 128 bytes, in both hooks, exactly as the agent's signal.SanitizeKey does
long_id="$(printf 'a%.0s' $(seq 1 200))"
key128="$(printf 'a%.0s' $(seq 1 128))"
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_WAIT_ATTEMPTS=1" "STEPSECURITY_WAIT_INTERVAL_MS=10" "STEPSECURITY_DONE_WAIT_SECONDS=1"
printf 'Initialized' > "$box/agent/status/$key128.status"
out="$(env -i PATH="$PATH" BUILDKITE_JOB_ID="$long_id" "$bash_bin" -c "source '$box/hooks/environment'; echo survived" 2>&1)"
check "environment: a 200-byte job id gives a 128-byte marker key" test -f "$box/agent/markers/step_policy_jobstart.$key128.json"
check "environment: the 128-byte key is the one the status file is read under" has "agent initialized for job $key128" "$out"
printf 'run-long' > "$box/agent/status/$key128.done"
out="$(env -i PATH="$PATH" BUILDKITE_JOB_ID="$long_id" BUILDKITE_COMMIT=abc BUILDKITE_COMMAND_EXIT_STATUS=0 "$bash_bin" -c "source '$box/hooks/pre-exit'; echo survived" 2>&1)"
check "pre-exit: a 200-byte job id gives a 128-byte marker key" test -f "$box/agent/markers/step_policy_jobend.$key128.json"
check "pre-exit: the 128-byte key is the one the done file is read under" has "job end acknowledged: run-long" "$out"
cleanup
# a multibyte character is sanitised per byte (two underscores for a two-byte
# character) whatever locale the job runs in; a newline is one underscore
utf_id="$(printf 'j\303\251\nx')"
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(env -i PATH="$PATH" LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 BUILDKITE_JOB_ID="$utf_id" "$bash_bin" -c "source '$box/hooks/environment'; echo survived" 2>&1)"
check "environment: a two-byte character and a newline in the job id give three underscores (C locale, whatever the job's)" test -f "$box/agent/markers/step_policy_jobstart.j___x.json"
cleanup

# 13d. a hostile job id stays inside the agent's directories: the key is used
# only between a fixed prefix and a fixed suffix, so `..`, `/`, spaces and
# shell characters cannot name another path or run anything
hostile_id='../../etc/passwd; rm -rf /$(x) `y`'
hostile_key='.._.._etc_passwd__rm_-rf____x___y_'
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_WAIT_ATTEMPTS=1" "STEPSECURITY_WAIT_INTERVAL_MS=10" "STEPSECURITY_DONE_WAIT_SECONDS=1"
printf 'Initialized' > "$box/agent/status/$hostile_key.status"
printf 'run-h' > "$box/agent/status/$hostile_key.done"
printf 'line\n' > "$box/agent/status/$hostile_key.log"
out="$(env -i PATH="$PATH" BUILDKITE_JOB_ID="$hostile_id" "$bash_bin" -c "source '$box/hooks/environment'; echo survived" 2>&1)"
check "environment: a hostile job id is sanitised into the marker name" test -f "$box/agent/markers/step_policy_jobstart.$hostile_key.json"
check "environment: a hostile job id reads its own sanitised status file" has "agent initialized for job $hostile_key" "$out"
out="$(env -i PATH="$PATH" BUILDKITE_JOB_ID="$hostile_id" BUILDKITE_COMMIT=abc BUILDKITE_COMMAND_EXIT_STATUS=0 "$bash_bin" -c "source '$box/hooks/pre-exit'; echo survived" 2>&1)"
check "pre-exit: a hostile job id is sanitised into the marker name" test -f "$box/agent/markers/step_policy_jobend.$hostile_key.json"
check "pre-exit: a hostile job id prints its own sanitised log file" has "--- StepSecurity agent log for job $hostile_key" "$out"
check "hooks: a hostile job id created nothing outside markers/ and status/" test "$(find "$box" -type f | grep -v '/hooks/\|/agent/markers/\|/agent/status/' | wc -l | tr -d ' ')" = "0"
cleanup

# 14. no exec-marker fallback: an unwritable marker dir is reported, nothing is echoed
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
chmod 0555 "$box/agent/markers"
if [ "$(id -u)" != "0" ]; then
  out="$(run_hook environment)"; rc=$?
  check "environment: unwritable marker dir is reported, no exec fallback" has "could not write" "$out"
  check "environment: unwritable marker dir, fail-open rc 0" test "$rc" = "0"
  check "environment: unwritable marker dir, no step_policy_ exec marker in the output" lacks step_policy_jobstart_ "$out"
  out="$(run_hook pre-exit)"; rc=$?
  check "pre-exit: unwritable marker dir is reported, job end not signalled, rc 0" bash -c 'printf "%s" "$1" | grep -qF "job end not signalled" && [ "$2" = 0 ]' _ "$out" "$rc"
else
  echo "skip - unwritable marker dir group (root can write anywhere)"
fi
cleanup

# 15. pre-exit prints the job's own agent lines when the per-job done file appears
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=1"
printf 'run-7' > "$box/agent/status/job-1.done"
printf '[JobStart] source=hooks job=job-1\n[ServerPolicy] allow-list applied endpoints=3\n[dns-request-dropped] time=0 dnsID=2 questionType=A pid=200 exe=/usr/bin/curl domain=httpbin.org. matchedPolicy=STEPSECURITY_POLICY\n[JobEnd] complete reported\n' > "$box/agent/status/job-1.log"
printf 'SECRET-LINE-FROM-ANOTHER-JOB\n' > "$box/agent/status/job-2.log"
echo "SECRET-LINE-FROM-AGENT-LOG" > "$box/agent/agent.log"
out="$(run_hook pre-exit)"
check "pre-exit: per-job done is acknowledged with the run id" has "job end acknowledged: run-7" "$out"
check "pre-exit: the block opens with the Buildkite group header for this job" has "--- StepSecurity agent log for job job-1" "$out"
check "pre-exit: the job's agent lines are printed, prefixed" bash -c 'printf "%s" "$1" | grep -q "^\[stepsecurity-agent\] \[ServerPolicy\] allow-list applied endpoints=3$"' _ "$out"
check "pre-exit: the blocked line is printed, prefixed" bash -c 'printf "%s" "$1" | grep -q "^\[stepsecurity-agent\] \[dns-request-dropped\] .*domain=httpbin.org. matchedPolicy=STEPSECURITY_POLICY$"' _ "$out"
check "pre-exit: every line of the file is printed, in order, nothing else in the block" test "$(printf '%s\n' "$out" | sed -n 's/^\[stepsecurity-agent\] //p')" = "$(cat "$box/agent/status/job-1.log")"
check "pre-exit: another job's lines are not printed" lacks SECRET-LINE-FROM-ANOTHER "$out"
check "pre-exit: agent.log is not printed" lacks SECRET-LINE-FROM-AGENT "$out"
check "pre-exit: end marker keyed by the job id" test -f "$box/agent/markers/step_policy_jobend.job-1.json"
check "pre-exit: the hook does not remove the done or log file (the agent retires them)" test -f "$box/agent/status/job-1.done" -a -f "$box/agent/status/job-1.log"
cleanup

# 15b. the block is printed raw: a line of the file that starts with a
# Buildkite group marker (+++, ---, ~~~, ^^^) or holds an escaped control
# sequence cannot open a group or hide a line, because every line gets the
# prefix and nothing is re-interpreted (the agent escaped the content)
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=1"
printf 'run-8' > "$box/agent/status/job-1.done"
printf '[JobStart] source=hooks job=job-1\n+++ not a group: exe=/tmp/+++ evil\n--- not a group either\n~~~ nor this\n^^^ +++\n[dns-request-dropped] exe=/tmp/\\x1b[31mred\\x1b[0m domain=a\\nb.example\n' > "$box/agent/status/job-1.log"
out="$(run_hook pre-exit)"
check "pre-exit: a +++ line of the file is printed under the prefix" bash -c 'printf "%s" "$1" | grep -q "^\[stepsecurity-agent\] +++ not a group: exe=/tmp/+++ evil$"' _ "$out"
check "pre-exit: no line of the output but the header starts with a group marker" test "$(printf '%s\n' "$out" | grep -c '^\(+++\|---\|~~~\|\^\^\^\)')" = "1"
check "pre-exit: the one group line is the hook's own header" test "$(printf '%s\n' "$out" | grep '^\(+++\|---\|~~~\|\^\^\^\)')" = "--- StepSecurity agent log for job job-1"
check "pre-exit: an escaped ESC sequence is printed as the four characters, not as an ESC byte" bash -c 'printf "%s" "$1" | grep -qF "[stepsecurity-agent] [dns-request-dropped] exe=/tmp/\\x1b[31mred\\x1b[0m domain=a\\nb.example" && ! printf "%s" "$1" | grep -q "$(printf "\033")"' _ "$out"
check "pre-exit: the block has exactly the file's six lines" test "$(printf '%s\n' "$out" | grep -c '^\[stepsecurity-agent\] ')" = "6"
cleanup

# 15c. the done file without a log file, and a log file the hook cannot read:
# the end is acknowledged, the reason is said, no header is printed
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=1"
printf 'run-9' > "$box/agent/status/job-1.done"
out="$(run_hook pre-exit)"; rc=$?
check "pre-exit: done without a log file: acknowledged, the missing file is named, rc 0" bash -c 'printf "%s" "$1" | grep -qF "job end acknowledged: run-9" && printf "%s" "$1" | grep -qF "no agent log file for this job" && [ "$2" = 0 ]' _ "$out" "$rc"
check "pre-exit: done without a log file: no group header" lacks "StepSecurity agent log" "$out"
cleanup
if [ "$(id -u)" != "0" ]; then
  sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=1"
  printf 'run-10' > "$box/agent/status/job-1.done"
  printf 'SECRET\n' > "$box/agent/status/job-1.log"; chmod 0000 "$box/agent/status/job-1.log"
  out="$(run_hook pre-exit)"; rc=$?
  check "pre-exit: an unreadable log file is reported, not printed, rc 0" bash -c 'printf "%s" "$1" | grep -qF "cannot read" && ! printf "%s" "$1" | grep -qF "SECRET" && ! printf "%s" "$1" | grep -qF "StepSecurity agent log" && [ "$2" = 0 ]' _ "$out" "$rc"
  cleanup
else
  echo "skip - unreadable log file group (root reads anything)"
fi

# 15d. STEPSECURITY_DONE_WAIT_SECONDS=0 skips the wait and the block
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_DONE_WAIT_SECONDS=0"
printf 'run-11' > "$box/agent/status/job-1.done"
printf 'line\n' > "$box/agent/status/job-1.log"
out="$(run_hook pre-exit)"
check "pre-exit: a done wait of 0 writes the marker and neither waits nor prints" bash -c '[ -f "$2" ] && ! printf "%s" "$1" | grep -qF "acknowledged" && ! printf "%s" "$1" | grep -qF "StepSecurity agent log"' _ "$out" "$box/agent/markers/step_policy_jobend.job-1.json"
cleanup

# 16. no job id: the hooks say so and do nothing (unkeyed inputs are gone since the per-job engine)
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(env -i PATH="$PATH" "$bash_bin" -c "source '$box/hooks/environment'; echo survived" 2>&1)"; rc=$?
check "environment: empty BUILDKITE_JOB_ID writes no marker" test "$(count "$box/agent/markers")" = "0"
check "environment: empty BUILDKITE_JOB_ID is reported and fail-open" bash -c 'printf "%s" "$1" | grep -qF "BUILDKITE_JOB_ID is empty" && printf "%s" "$1" | grep -qF survived && [ "$2" = 0 ]' _ "$out" "$rc"
out="$(env -i PATH="$PATH" "$bash_bin" -c "source '$box/hooks/pre-exit'; echo survived" 2>&1)"; rc=$?
check "pre-exit: empty BUILDKITE_JOB_ID writes no marker and is reported" bash -c '[ "$(ls "$3" | wc -l | tr -d " ")" = 0 ] && printf "%s" "$1" | grep -qF "BUILDKITE_JOB_ID is empty" && printf "%s" "$1" | grep -qF survived && [ "$2" = 0 ]' _ "$out" "$rc" "$box/agent/markers"
cleanup
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" "STEPSECURITY_FAIL_CLOSED=true" $fast
out="$(env -i PATH="$PATH" "$bash_bin" -c "source '$box/hooks/environment'; echo survived" 2>&1)"; rc=$?
check "environment: empty BUILDKITE_JOB_ID under fail-closed fails the job" bash -c '[ "$2" = 1 ] && ! printf "%s" "$1" | grep -qF survived' _ "$out" "$rc"
cleanup

# 17. the hooks leave nothing behind in the bootstrap shell: no function, no
# variable of theirs, and the job's PATH restored
sandbox; write_conf "STEPSECURITY_AGENT_DIR=$box/agent" $fast
out="$(env -i PATH="/job/bin:$PATH" BUILDKITE_JOB_ID="job-1" "$bash_bin" -c "source '$box/hooks/environment'; source '$box/hooks/pre-exit'; declare -F | grep -c stepsecurity; set | grep -c '^\(job_key\|agent_dir\|status_dir\|stepsecurity_hook_rc\|json\|payload\)='; echo \"PATH=\$PATH\"" 2>&1)"
check "hooks: no function and no variable of the hooks survive sourcing" bash -c 'printf "%s\n" "$1" | grep -qx 0 && [ "$(printf "%s\n" "$1" | grep -cx 0)" = 2 ]' _ "$out"
check "hooks: the job's PATH is restored after each hook" has "PATH=/job/bin:" "$out"
cleanup

echo
echo "$checks checks, $fails failed"
if [ "$fails" -eq 0 ]; then echo "all hook tests passed"; else echo "$fails hook test(s) failed"; fi
exit "$fails"
