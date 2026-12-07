# claude-mem for fleet-local (LOCAL ONLY): the upstream runtime, packaged as one
# kind-loaded image that backs all three containers of the pod in claude-mem.yaml — the
# worker (bun, run directly), the MCP recall server (stdio fronted by supergateway as
# streamable-HTTP on :3123, the exact shape of deploy/webfetch), and the guard sidecar
# (node, script from a ConfigMap) that is the only port the Service publishes. Every
# kagent harness binds <tenant>-mcp-claude-mem -> guard :3124 -> THIS MCP endpoint for
# recall, and posts its lifecycle hooks to the same guard for capture.
#
# Why this subset of the upstream stack, and not the whole thing:
#   claude-mem's upstream docker-compose runs the server-beta runtime — Postgres
#   + Valkey + a BullMQ worker + an HTTP server on :37877. fleet-local never needs
#   any of that. What it does need is the pair of local processes upstream itself
#   runs: worker-service.cjs owns the SQLite DB on the PVC and is the sink for hook
#   capture (the ONLY writer), and mcp-server.cjs is the recall surface a harness binds
#   — session_start_context, search, save_memory — as an HTTP client of that worker,
#   not a DB reader. Hence CLAUDE_MEM_WORKER_AUTOSTART=false on the MCP container: the
#   pod runs the worker as its own container instead of letting supergateway's child
#   spawn a second one over the same file (and leave it as a zombie, PID 1 here being
#   node). The observer that auto-summarizes captured turns stays off
#   (CLAUDE_MEM_OBSERVER_ENABLED=false): this pod holds no model credential and its
#   egress is DNS-only, so capture stores what the hooks report. One PVC, no
#   third-party key, no model call: a self-contained local service.
#
# The runtime is cloned from the pinned tag at build time (not vendored into the
# repo) and its plugin dependencies installed exactly as upstream's own
# docker/claude-mem/Dockerfile does. Build happens on the operator's machine
# (kind load) — docker build has network; the running pod needs none (egress is
# DNS-only, see claude-mem.yaml).
FROM node:20-trixie

# glibc base, not Alpine and not plain node:20-bookworm: upstream pins trixie
# because tree-sitter-cli 0.26's grammar postinstalls and the tree-sitter runtime
# need glibc >= 2.39 (the tree-sitter grammars are what mcp-server.cjs's search
# path links against). sqlite3 gives the pod a CLI to inspect the PVC in t33.
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git curl ca-certificates unzip jq procps sqlite3 \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

# Bun: the claude-mem tooling (hooks/worker) runs under bun; the MCP server itself
# runs under node via supergateway, but the pinned tag's install path expects bun
# on PATH, so match upstream's image rather than fight its scripts.
ARG BUN_VERSION=1.3.12
ENV BUN_INSTALL="/usr/local/bun"
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" \
 && chmod -R a+rX /usr/local/bun
ENV PATH="/usr/local/bun/bin:${PATH}"

# Pin the tag so the image is reproducible and the MCP tool names the BFF client
# speaks (session_start_context / save_memory / search) match a known release.
# Bump deliberately, and re-run scripts/fixes/t33-claude-mem.sh, whose tools/list
# probe is what catches a renamed or dropped tool before it reaches a turn.
ARG CLAUDE_MEM_VERSION=v17.1.1
RUN git clone --depth 1 --branch "${CLAUDE_MEM_VERSION}" \
      https://github.com/thedotmack/claude-mem.git /opt/claude-mem

# Install the plugin runtime deps the stdio MCP server loads (zod/tree-sitter),
# skipping onnxruntime's ~370MB CUDA provider — vector search runs on CPU here and
# this image has no CUDA runtime to load it with. Same guard upstream uses.
RUN cd /opt/claude-mem/plugin \
 && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install --omit=dev --legacy-peer-deps \
 && npm cache clean --force

# supergateway is deliberately NOT installed: it fronted this server until
# 2026-12, leaked one unreaped child per streamable-HTTP session (5,112 zombies
# measured in the live pod), and the pinned tag runs the SAME transport natively
# via CLAUDE_MEM_MCP_HTTP — one process, nothing to reap. Identical defect and
# identical fix as deploy/webfetch.

# Non-root: the pod runs as uid/gid 10001 and the PVC is chowned to it via the
# Deployment's fsGroup, so the SQLite DB under /data is writable. HOME points at
# a writable dir so any ~/.claude-mem fallback lands somewhere sane.
RUN useradd -u 10001 -m -d /home/cm cm \
 && mkdir -p /home/cm/.claude-mem /data \
 && chown -R 10001:10001 /home/cm /data /opt/claude-mem
USER 10001
ENV HOME=/home/cm \
    CLAUDE_MEM_DATA_DIR=/data \
    # Serve streamable-HTTP natively (the manifest re-states these; the native
    # default port is 37790, so the override is what puts it on the Service port).
    CLAUDE_MEM_MCP_HTTP=1 \
    CLAUDE_MEM_MCP_HTTP_HOST=127.0.0.1 \
    CLAUDE_MEM_MCP_HTTP_PORT=3123 \
    # No claude-mem cloud account / magic-link sign-in (the whole point of a
    # self-contained local service). README confirms this skips all account flow.
    CLAUDE_MEM_ONLINE_OPTIN=false \
    # Force the local SQLite runtime. Explicit so a future default flip in the
    # pinned tag cannot silently make this pod start expecting Postgres/Valkey.
    CLAUDE_MEM_RUNTIME=sqlite \
    CLAUDE_MEM_CHROMA_ENABLED=false

EXPOSE 3123
# Run the pinned MCP server (the committed built artifact upstream's own image COPYs and
# runs via plugin/.mcp.json) in its own streamable-HTTP mode on :3123, path /mcp. The
# binding is loopback-only by the server's own rule; nothing outside the pod dials it —
# the guard on :3124 is the Service port, and it is what the RemoteMCPServer CR names.
ENTRYPOINT ["node", "/opt/claude-mem/plugin/scripts/mcp-server.cjs"]
