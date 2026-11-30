# claude-mem for fleet-local (LOCAL ONLY): the memory MCP server, packaged as a
# kind-loaded image and fronted by supergateway as a streamable-HTTP MCP endpoint
# — the exact shape of deploy/webfetch (see that Dockerfile). Both the BFF A2A
# facade (src/memory/claudeMem.ts) and every kagent harness (tenant-values.ts
# binds <tenant>-mcp-claude-mem onto all templates) dial THIS one endpoint.
#
# Why just the MCP server and not the whole upstream stack:
#   claude-mem's upstream docker-compose runs the server-beta runtime — Postgres
#   + Valkey + a BullMQ worker + an HTTP server on :37877. fleet-local never needs
#   any of that. Every capability this feature uses — session_start_context,
#   save_memory, search — lives in the SINGLE-FILE stdio MCP server the harness
#   binds (plugin/scripts/mcp-server.cjs), which reads and writes the local SQLite
#   DB directly. The BFF records memory through save_memory (the facade already
#   holds the whole turn), so the observer worker that auto-compresses hook
#   activity is not part of the fleet path. One process, one PVC, no third-party
#   key, no model call: this stays a self-contained local service.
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

# supergateway v4 ONLY: v2's CLI has no streamable-HTTP output (--outputTransport
# is stdio|sse|ws) and silently serves SSE, so the agent-side POST /mcp 404s.
# Identical constraint as deploy/webfetch.
RUN npm install -g --omit=dev supergateway@4

# Non-root: the pod runs as uid/gid 10001 and the PVC is chowned to it via the
# Deployment's fsGroup, so the SQLite DB under /data is writable. HOME points at
# a writable dir so any ~/.claude-mem fallback lands somewhere sane.
RUN useradd -u 10001 -m -d /home/cm cm \
 && mkdir -p /home/cm/.claude-mem /data \
 && chown -R 10001:10001 /home/cm /data /opt/claude-mem
USER 10001
ENV HOME=/home/cm \
    CLAUDE_MEM_DATA_DIR=/data \
    # No claude-mem cloud account / magic-link sign-in (the whole point of a
    # self-contained local service). README confirms this skips all account flow.
    CLAUDE_MEM_ONLINE_OPTIN=false \
    # Force the local SQLite runtime. Explicit so a future default flip in the
    # pinned tag cannot silently make this pod start expecting Postgres/Valkey.
    CLAUDE_MEM_RUNTIME=sqlite \
    CLAUDE_MEM_CHROMA_ENABLED=false

EXPOSE 3123
# Front the pinned MCP server (stdio) as streamable-HTTP on :3123, path /mcp —
# the endpoint the RemoteMCPServer CR and the BFF both name. mcp-server.cjs is the
# committed built artifact upstream's own image COPYs and runs via plugin/.mcp.json.
ENTRYPOINT ["supergateway", \
  "--stdio", "node /opt/claude-mem/plugin/scripts/mcp-server.cjs", \
  "--outputTransport", "streamableHttp", \
  "--port", "3123"]
