# StepSecurity GitHub Actions Runner Job Hooks

This repository publishes the StepSecurity job-hook bundles used by GitHub
Actions self-hosted runners: `pre.js` for `ACTIONS_RUNNER_HOOK_JOB_STARTED` and
`post.js` for `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`.

These hooks are meant to be invoked from small wrapper scripts on the runner.
The wrappers set environment-specific configuration, fetch or locate the hook
bundle, and execute it with `node`.

The hooks generate per-job correlation IDs, enforce policies from the Policy
Store, drive the Harden-Runner agent around each job, and publish job summaries.
Most runner configurations require a preinstalled agent. On ephemeral Linux
VMs using GitHub Enterprise Server (GHES) or AWS CodeBuild, the hooks install
and start the agent themselves.

`node` must be installed on the runner and available on `PATH` as `node`.
Proxy support requires a newer Node.js; see [HTTP proxy](#http-proxy).

## Linux runner modes

| Mode / runner | Agent lifecycle |
| --- | --- |
| `k8s` | Uses the existing agent integration; hooks coordinate policy checks and summaries. |
| `custom-vm` | Uses the agent and configuration baked into a GitHub-hosted custom image. |
| `vm`, persistent | Uses the preinstalled agent when `agent.json` contains `"is_persistent": true`. |
| `vm`, ephemeral GHES or CodeBuild | Downloads, configures, and starts the agent for the job. |
| `vm`, other ephemeral runners | Uses the preinstalled agent. |

`STEP_HOOK_MODE` defaults to `vm`; set it explicitly for Kubernetes or custom
VMs. Persistent-agent detection takes precedence over GHES / CodeBuild
detection. The new installation flow is Linux-only.

### Ephemeral GHES and CodeBuild runners

The managed-agent flow is selected when the origin of `GITHUB_SERVER_URL` is
not `https://github.com` (a trailing slash, path, default port or letter case
does not matter), or `CODEBUILD_RUNNER_TYPE=GITHUB`. An unset or empty
`GITHUB_SERVER_URL` is treated as GitHub.com. Both environments require
`STEP_CUSTOMER` and `STEP_API_KEY`; GHES also requires `STEP_SERVER_NAME`.
Missing identity values cause the pre-hook to log a warning and skip installation.

The pre-hook fetches the Policy Store configuration and the latest agent release
metadata from `STEP_API`, selects the Linux amd64 or arm64 asset, downloads it
(with a fallback URL on download failure), and verifies its SHA-256 checksum.
It extracts the archive with `tar` and writes the binary and job-specific
`agent.json` under `STEP_AGENT_ROOT`.

When `STEP_AGENT_BAKED` is true, the agent tar is expected to be baked into the
VM image under `STEP_AGENT_ROOT` with its release name (for example
`harden-runner_1.9.3_linux_amd64.tar.gz`). The pre-hook installs from that tar
instead of fetching and downloading the latest release, and does not verify its
checksum; verify it when baking the image.

- GHES runners outside CodeBuild use the default agent and the release's
  `agent.service`, installed under `/etc/systemd/system`. This requires root
  privileges, systemd, and `sudo` for the service commands.
- CodeBuild uses the bravo agent as a detached process, with stdout and stderr
  captured in `agent.stdout`; systemd is not required.
- GHES policy requests and insights URLs use the owner scope
  `<customer>::<server_name>::<owner>`.

The pre-hook waits up to roughly nine seconds for `agent.status` and prints an
insights URL using `STEP_WEB_URL`. The post-hook signals completion through
`post_event.json` for the default agent or an external `echo` marker for bravo,
then waits up to ten seconds for `done.json` and prints agent logs. The managed
post-hook fetches a job summary on GitHub.com; it skips that fetch on GHES.

### Kubernetes (ARC) runners on GHES and data residency

On GHES and data residency (`*.ghe.com`) the StepSecurity API identifies an org
as `<customer>::<server_name>::<owner>`. Set `STEP_CUSTOMER` and
`STEP_SERVER_NAME` in the hook wrapper scripts or on the runner container:

```bash
#!/bin/bash
export STEP_HOOK_MODE="k8s"
export STEP_CUSTOMER="<customer>"
export STEP_SERVER_NAME="<server_name>"
/home/runner/externals/node24/bin/node /job-hooks/pre.js
```

The Kubernetes hooks then use the scoped owner for the Policy Store check, the
policy signal read by the Harden-Runner DaemonSet, the policy status poll, the
job summary, and the dashboard links in annotations. If either variable is
missing on GHES or data residency, the hooks log a warning and an error
annotation, skip the Policy Store check and the job summary, and let the job
continue. GitHub.com behaviour is unchanged.

## Configuration

All configuration is environment-driven so a single published bundle works
across environments. In practice, set these in the wrapper script that invokes
`pre.js` / `post.js`, or in the runner service environment if you want them to
apply to every job on that runner.

| Variable                  | Default                                | Description                                                             |
| ------------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| `STEP_API`                | `https://agent.api.stepsecurity.io/v1` | StepSecurity API base URL, including managed-agent release metadata. |
| `STEP_TELEMETRY_URL`      | `https://prod.app-api.stepsecurity.io/v1` | Telemetry endpoint written into managed-agent `agent.json`; also fills missing values for Linux persistent agents. |
| `STEP_WEB_URL`           | `https://app.stepsecurity.io`           | Base URL for security insights links in logs and annotations. |
| `STEP_CUSTOMER`          | Empty                                  | Customer identity required for managed-agent installation, and for Kubernetes runners on GHES and data residency. |
| `STEP_SERVER_NAME`       | Empty                                  | Server identity required on GHES and data residency, for managed-agent installation and Kubernetes runners. |
| `STEP_API_KEY`           | Empty                                  | API key required for managed-agent installation and authenticated policy fetches. |
| `STEP_AGENT_ROOT`         | `/home/agent`                          | Linux agent directory, including configuration, state, logs, and the managed-agent binary. |
| `STEP_AGENT_BAKED`        | `false`                                | Install the managed agent from the release tar baked into `STEP_AGENT_ROOT` instead of downloading it. |
| `STEP_AGENT_ROOT_MACOS`   | `/opt/step-security`                   | macOS agent directory (agent.json, done.json, policy-data files). |
| `STEP_AGENT_ROOT_WINDOWS` | `C:\agent`                             | Windows agent directory.                                                |
| `STEP_HOOK_MODE`          | `vm`                                   | Force the hook variant: `vm`, `k8s` (Linux only), or `custom-vm`.       |
| `STEP_HOOK_CONNECT_TIMEOUT_MS` | `5000`                           | HTTP socket inactivity timeout in milliseconds for policy, summary, and release metadata calls. |
| `STEP_HOOK_MAX_ATTEMPTS`  | `4`                                    | Total HTTP attempts per request, including the initial attempt. Set `2` for one retry. |
| `STEP_HOOK_RETRY_DELAY_MS` | `1000`                                | Delay in milliseconds before each retry attempt.                        |
| `STEP_HOOK_RETRY_ON_CONNREFUSED` | `true`                         | Whether `ECONNREFUSED` request failures should be retried.              |
| `STEP_HOOK_K8S_POLL_TIMEOUT_MS` | `10000`                         | k8s-only maximum outer wait time for policy application in the pre-hook. |
| `STEP_HOOK_K8S_POLL_INTERVAL_MS` | `1000`                        | k8s-only delay in milliseconds between policy-status checks in the pre-hook. |
| `STEP_HOOK_K8S_SLEEP_FALLBACK_MS` | `10000`                       | k8s-only sleep duration in milliseconds when policy status resolves to `SLEEP`. |
| `STEP_SR_NPMRC_MODE`      | `600`                                  | File mode of the per-job npm config for secure-registry. Set `644` when jobs run in containers as a non-root user. |
| `STEP_SR_SESSION_TIMEOUT_MS` | `10000`                             | HTTP socket inactivity timeout in milliseconds for secure-registry requests. |
| `STEP_SR_SUMMARY_RETRY_DELAY_MS` | `3000`                          | Delay in milliseconds before retrying an empty secure-registry summary. |

Notes:

- `STEP_API` and `STEP_TELEMETRY_URL` are the main per-environment overrides.
- `STEP_AGENT_ROOT`, `STEP_AGENT_ROOT_MACOS`, and `STEP_AGENT_ROOT_WINDOWS`
  are OS-specific. Set only the one that matches the runner OS.
- `STEP_HOOK_MODE` is the explicit override for runner topology selection.
- `STEP_HOOK_MAX_ATTEMPTS=2` gives you one retry after the initial request.
- Agent archive downloads use a separate 30-second socket inactivity timeout.
  The HTTP retry settings apply to release metadata, not archive downloads.
- The sample wrapper assigns configuration values explicitly, including empty
  identity values. Edit those assignments or change them to preserve inherited
  values before supplying configuration through the runner service environment.

### HTTP proxy

The hooks honor the standard proxy variables for policy, summary, release
metadata, and agent download requests:

| Variable | Description |
| --- | --- |
| `HTTPS_PROXY` / `https_proxy` | Proxy URL for HTTPS requests, e.g. `http://proxy.corp:3128`. Credentials may be embedded as `http://user:pass@host:port` (URL-encode special characters). |
| `HTTP_PROXY` / `http_proxy` | Proxy URL for plain-HTTP requests. |
| `NO_PROXY` / `no_proxy` | Comma-separated hosts to reach directly, e.g. `localhost,.internal.corp`. Use `.example.com` or `*.example.com` to match subdomains (a bare `example.com` matches only that host). `*` bypasses the proxy for all hosts. |

Proxy support requires Node.js 22.21+ or 24.5+. Older versions ignore these
variables and connect directly, so requests fail on networks that only allow
traffic through the proxy.

Set the variables in the runner service environment or the wrapper script. The
sample wrapper preserves the runner environment through `sudo` (see
[Linux wrapper setup](#linux-wrapper-setup)), and its `curl` bundle downloads
honor the same variables.

The proxy settings apply only to requests made by the hooks. The agent's own
telemetry is configured separately.

## Secure registry

When the Policy Store enables secure-registry for a run, the Linux VM and ARC
pre-hooks point npm at the tenant's secure-registry for that job, and the
post-hook removes the configuration and adds a summary. npm is left unchanged
when it already uses a non-default registry or when setup fails.

## Runner hook variables

Point the GitHub Actions runner hook variables at the installed wrapper scripts:

| Variable                            | Value                                |
| ----------------------------------- | ------------------------------------ |
| `ACTIONS_RUNNER_HOOK_JOB_STARTED`   | Path to the pre-job wrapper script.  |
| `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` | Path to the post-job wrapper script. |

The runner must have `node` available on `PATH` as `node` when these hooks run.

## GitLab provider

The GitLab provider (`--provider gitlab`) supports the following parameters:

| Option | Environment variable | Description |
| --- | --- | --- |
| `--customer` | `STEP_GITLAB_CUSTOMER` | Customer identity. Required. |
| `--api-key` | `STEP_GITLAB_API_KEY` | API key. Required. |
| `--server-name` | `STEP_GITLAB_SERVER_NAME` | Server identity. Required. |
| `--version` | `STEP_GITLAB_AGENT_VERSION_WINDOWS` | Agent version to install. Required. |
| `--api` | `STEP_API` | StepSecurity API base URL. |
| `--telemetry-url` | `STEP_TELEMETRY_URL` | Telemetry endpoint. |

## Linux wrapper setup

Use [scripts/wrapper.sh](scripts/wrapper.sh) as the starting point. Configure its
environment values and set `HOOK_RELEASE_BASE` to the desired published release
before installation. Expose the same wrapper as `pre.sh` and `post.sh`; the
basename selects the phase:

```bash
sudo install -d /opt/step-security
sudo install -m 0755 ./scripts/wrapper.sh /opt/step-security/wrapper.sh
sudo ln -sf /opt/step-security/wrapper.sh /opt/step-security/pre.sh
sudo ln -sf /opt/step-security/wrapper.sh /opt/step-security/post.sh
```

When provisioning as root, run these commands without `sudo`. Set the runner
hook variables to `/opt/step-security/pre.sh` and `/opt/step-security/post.sh`.

The wrapper requires Bash, `curl`, and `node`. The pre-hook downloads missing
bundles into `/tmp/gha-hooks`; the post-hook uses the cached bundle. Existing
cached bundles are reused, so changing the release URL also requires refreshing
the cache. Managed-agent installation additionally requires `tar` with gzip
support and access to the release download URLs.

The wrapper runs Node directly when already root, including on CodeBuild.
Otherwise it uses `sudo` with an explicit environment list:

```bash
vars="$(compgen -e | paste -sd, -)"
sudo --preserve-env="$vars" env node "${PRE_JS}"
```

The wrapper exits successfully after hook errors. A blocking workflow run policy
can still cancel the job by terminating the runner worker.

## VM v2 (opt-in)

Set `STEP_HOOK_V2=true` in the runner-owned configuration for **both** hook
phases to select the new lifecycle on standalone GitHub Actions Linux and
Windows x64 VMs (`STEP_HOOK_MODE=vm` or `custom-vm`). The default remains the
legacy flow; this flag does not opt ARC, macOS, or GitLab into v2. Enable it
only on dedicated, single-job VMs where a Harden-Runner Action step will not
also install or finalize the agent. Adoption is one-way for a VM.

Use the normal `npm run build` and deploy the matching `dist/pre.js` and
`dist/post.js` from the same release through the existing wrappers. Verify
`dist/checksums.txt`. On privileged runners, provision the wrappers, bundles,
Node executable, mode flag, and credentials under operator control; do not
load privileged hooks from a path writable by jobs. Set the flag and agent
credentials in provisioning, not workflow steps. Linux requires root or
provisioned `sudo` and `tar`. Both Alpha and Bravo run directly as detached
processes; v2 installs no systemd unit. Disable any legacy `agent.service`
autostart when migrating a runner. The hook stops a compatible running legacy
service before replacing its files. Windows requires an elevated runner,
PowerShell, and `tar.exe`; the service is `StepSecurityAgent`.

The v2 pre-hook requires non-empty `STEP_CUSTOMER` and `STEP_API_KEY` values
before preparing an agent. `STEP_API`, `STEP_TELEMETRY_URL`, and
`STEP_SERVER_NAME` keep their existing meanings. Override the default install
root with `STEP_AGENT_ROOT` on Linux (`/home/agent`) or `STEP_AGENT_ROOT_WINDOWS`
on Windows (`C:\agent`). Use the same absolute path for both hooks. Provision
its parent directories first. The hook does not enforce directory ownership,
permissions, or ACLs; provision the agent directories and their parents so jobs
cannot modify or replace them. Current Windows agents still write readiness,
completion, and logs under `C:\agent`, even when using a different install root.
On Linux, `STEP_AGENT_PERSISTENT=true` enables persistent agent
behavior and selects Bravo by default. Set `STEP_AGENT_VARIANT=alpha` alongside
it to use persistent Alpha, or set `STEP_AGENT_VARIANT=bravo` to select Bravo
explicitly. The override does not change persistence and is ignored on Windows
and CodeBuild. Provision the matching agent variant when using a baked agent.
Use tracer-only mode for Linux. `STEP_HOOK_MODE=custom-vm`
uses the baked executable. With auto-update off, `STEP_AGENT_BAKED=true` on
an ordinary VM uses the agent executable already in the configured root. If
it is missing, the hook extracts the release archive verified at provisioning.
Ordinary VMs without a baked agent always use the authenticated Agent API
`target-version` endpoint.
On baked or custom VMs, `STEP_AGENT_AUTO_UPDATE=true` tries the policy-selected
release first. An archive used as fallback must have a matching `.sha256`
sidecar containing the hex digest; custom VMs retain their original baked
binary across updates so it remains available as a fallback.
The hook never falls back to the public latest release. If neither a target nor
a usable baked fallback is available, startup fails open. Provision optional
custom-image flags supported by the release through policy and runner context,
not a legacy config template.

Pre evaluates cancellation before startup. Linux starts with the current
policy or audit fallback. Windows starts in audit, then uses the legacy
`step_policy_prejob_…` marker so the agent fetches the policy and reports it
to Insights. The Windows acknowledgment means the handler finished, not
that enforcement succeeded. Pre enables secure-registry after initialization
and the Windows policy wait. Startup failures are
fail-open. On nonpersistent Linux (`STEP_AGENT_PERSISTENT=false` or unset),
post finalizes without stopping the agent or deleting its files. Bravo uses
`step_policy_jobend`; Alpha keeps its existing completion signal. Use this
mode only when provisioning destroys the VM after one job. On persistent
Linux and Windows, post also stops the agent and removes job files after
confirmed shutdown. Post attempts the summary after an acknowledgment or
confirmed shutdown. A stop failure leaves runtime state for retry: take the
VM out of service rather than manually removing that state. Validate clean
boot and a second job on Linux and Windows, including Windows hosted-mode
telemetry and networking, before enrolling reusable pools.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

The build produces `dist/pre.js`, `dist/post.js`, and `dist/checksums.txt`.
