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
detection. Managed agent installation is Linux-only; Windows uses a preinstalled
service and can update that service when `STEP_AGENT_AUTO_UPDATE` is enabled.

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
`harden-runner_1.9.3_linux_amd64.tar.gz`). With auto-update off, the pre-hook
installs from that tar instead of downloading the latest release. Verify the
archive when baking the image.

With auto-update on, a managed runner without an installed agent can use the
baked archive if it cannot resolve or install the selected target. Bake exactly
one archive for the runner's variant and architecture, and put the trusted
SHA-256 digest (64 hexadecimal characters, no filename) in a sibling file named
`<archive>.sha256`. The hook checks the digest before extracting the fallback.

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
| `STEP_AGENT_AUTO_UPDATE` | `false`                                | Opt eligible standalone Linux and native x64 Windows hooks into the authenticated, backend-selected agent target. Managed Linux uses `STEP_API_KEY`; Linux preinstalled and Windows custom-VM modes use `agent.json`; Windows self-hosted uses `config.json`. |
| `STEP_AGENT_ROOT`         | `/home/agent`                          | Linux agent directory, including configuration, state, logs, and the managed-agent binary. |
| `STEP_AGENT_BAKED`        | `false`                                | Use the managed agent archive baked into `STEP_AGENT_ROOT`. With auto-update enabled, use it only as a verified fallback when no agent is installed. |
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
- Agent auto-update currently supports managed GHES/CodeBuild, persistent VM,
  and custom-VM Linux paths, plus native x64 Windows self-hosted and custom-VM
  service installs. When disabled, each path keeps its existing behavior.
  Managed Linux installation continues to use its legacy release selection;
  enrolled updates use the API-selected asset instead of the baked archive.
  Preinstalled updates preserve the existing service definition and config.
  The pre-hook logs auto-update availability and local opt-in as text fields.
  If it cannot obtain an update target, including when the customer policy
  disables updates, the hook leaves the installed agent alone and checks the
  configured service for readiness. Managed Linux can install a verified baked
  fallback when no agent is installed and the target cannot be resolved or
  installed. Enrolled hooks stop the runner worker if no agent becomes ready.
  Windows updates use the existing job policy acknowledgment as a readiness check.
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

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

The build produces `dist/pre.js`, `dist/post.js`, and `dist/checksums.txt`.
