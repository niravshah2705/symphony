#!/usr/bin/env bash
# Setup step 12 — claude-mem memory service (worker MCP + PVC), LOCAL ONLY.
# Thin, idempotent wrapper over scripts/fixes/t33-claude-mem.sh, which builds the
# image, applies deploy/claude-mem/claude-mem.yaml, probes the MCP contract, and —
# with ENABLE_TENANTS=1 (the default) — sets CLAUDE_MEM_URL on the BFF and re-renders
# tenants so every harness/template binds the memory MCP.
#
# Runs AFTER the cluster + LiteLLM + kagent + BFF exist (steps 1-9). It is optional
# for a minimal stack: unset CLAUDE_MEM_URL and the whole feature is byte-identical
# to a deployment without it.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "STEP12 — claude-mem (local memory MCP) via t33"
bash scripts/fixes/t33-claude-mem.sh
say "STEP12 OK — claude-mem live; chats are primed + recorded when CLAUDE_MEM_URL is set."
