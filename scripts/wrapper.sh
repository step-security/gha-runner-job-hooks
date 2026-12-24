#!/bin/bash
#
# StepSecurity job-hook wrapper.
#
# Install once and expose it under two names so the runner can call it for both
# hook phases (the basename selects which bundle to run):
#
#   sudo install -m 0755 ./scripts/wrapper.sh /opt/step-security/wrapper.sh
#   sudo ln -sf /opt/step-security/wrapper.sh /opt/step-security/pre.sh
#   sudo ln -sf /opt/step-security/wrapper.sh /opt/step-security/post.sh
#
# Point the runner at the symlinks:
#
#   ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/step-security/pre.sh
#   ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/opt/step-security/post.sh
#
# It caches the hook bundles under /tmp and runs the matching file with `sudo`
# (or directly when already root, e.g. CodeBuild, which has no sudo binary).
# Only the pre-job phase performs the download step. It always exits 0 so a hook
# problem never fails the workflow job.
# Requires curl, node, and sudo on PATH.

# --- Hook configuration -----------------------------------------------------
export STEP_HOOK_MODE="vm" # vm | k8s | custom-vm
# Optional: select the v2 lifecycle for both phases on a standalone VM.
# export STEP_HOOK_V2="true"
# VM v2 on Linux: override agent selection independently of persistence.
# export STEP_AGENT_VARIANT="alpha" # alpha | bravo; ignored on CodeBuild
# export STEP_AGENT_PERSISTENT="true"
export STEP_AGENT_ROOT="/home/agent"
# Agent identity, required on ephemeral GHES / CodeBuild runners where the hooks
# install the agent (server name is GHES-only).
export STEP_CUSTOMER=""
export STEP_SERVER_NAME=""
export STEP_API_KEY=""
# Optional overrides (defaults target StepSecurity prod):
# export STEP_API="https://agent.api.stepsecurity.io/v1"
# export STEP_TELEMETRY_URL="https://prod.app-api.stepsecurity.io/v1"
# export STEP_WEB_URL="https://app.stepsecurity.io"
# export STEP_HOOK_CONNECT_TIMEOUT_MS="2000"
# export STEP_HOOK_MAX_ATTEMPTS="2"
# export STEP_HOOK_RETRY_DELAY_MS="1000"
# export STEP_HOOK_RETRY_ON_CONNREFUSED="false"
# export STEP_HOOK_K8S_POLL_TIMEOUT_MS="10000"
# export STEP_HOOK_K8S_POLL_INTERVAL_MS="1000"
# export STEP_HOOK_K8S_SLEEP_FALLBACK_MS="3000"
# Set when the agent tar is baked into the VM image under STEP_AGENT_ROOT:
# export STEP_AGENT_BAKED="true"

# --- Hook source (GitHub release) -------------------------------------------
# TODO: replace with the real release download base URL.
HOOK_RELEASE_BASE="https://github.com/step-security/gha-runner-job-hooks/releases/download/v1.0.0"
HOOKS_DIR="/tmp/gha-hooks"
PRE_JS="${HOOKS_DIR}/pre.js"
POST_JS="${HOOKS_DIR}/post.js"

# Preserve the runner environment by listing it explicitly: on Ubuntu 26
# `sudo` does not support `-E`.
SUDO=(sudo --preserve-env="$(compgen -e | paste -sd, -)" env)
if [[ "$(id -u)" == "0" ]]; then
  SUDO=()
fi

if [[ "$(basename "$0")" == pre.sh ]]; then
  mkdir -p "${HOOKS_DIR}"

  if [[ ! -f "${PRE_JS}" ]]; then
    curl -fsSL "${HOOK_RELEASE_BASE}/pre.js" -o "${PRE_JS}"
  fi

  if [[ ! -f "${POST_JS}" ]]; then
    curl -fsSL "${HOOK_RELEASE_BASE}/post.js" -o "${POST_JS}"
  fi

  "${SUDO[@]}" node "${PRE_JS}"
else
  "${SUDO[@]}" node "${POST_JS}"
fi

exit 0
