# Qoder (qodercli) native harness runtime image.
# EXPERIMENTAL — published via go/harness/runtime-images.csv; no in-cluster kagent translator yet.
# Build context is the module root:  docker build -f go/harness/qoder/Dockerfile go
#   --build-arg RUNTIME_VERSION=1.1.92
# QODER_PERSONAL_ACCESS_TOKEN; CANNOT run under egress proxy (fail closed).
ARG BASE_IMAGE_REGISTRY=cgr.dev
ARG BUILDPLATFORM
ARG BUN_VERSION=1.3.12
FROM --platform=$BUILDPLATFORM ${BASE_IMAGE_REGISTRY}/chainguard/go:latest AS builder
ARG TARGETARCH
ARG TARGETOS

WORKDIR /workspace
COPY go.mod go.sum ./
COPY api/ api/
COPY adk/ adk/
COPY core/ core/
COPY harness/ harness/
COPY pkg/ pkg/
RUN --mount=type=cache,target=/root/go/pkg/mod,rw \
    --mount=type=cache,target=/root/.cache/go-build,rw \
    CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} \
    go build -trimpath -o /qoder-runtime ./harness/qoder/cmd

# The bun runtime for the claude-mem hook client, pinned to the version the memory service image
# installs. Declared as a stage so the final image COPYs one binary out of it instead of running an
# installer; this stage contributes no other layers.
FROM oven/bun:${BUN_VERSION} AS claude-mem-bun

FROM node:22-slim
# Must equal config.PinnedQoderVersion. CI passes it from the go/harness/runtime-images.csv row,
# so this default only governs a local `docker build` that omits --build-arg.
ARG RUNTIME_VERSION=1.1.92
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git curl \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @qoder-ai/qodercli@${RUNTIME_VERSION} \
    && groupadd --system -g 65532 runtime \
    && useradd --system --uid 65532 --gid runtime --home-dir /data --shell /usr/sbin/nologin runtime \
    && mkdir -p /data/adapter /data/qoder /data/workspace \
    && chown -R 65532:65532 /data

COPY --from=builder /qoder-runtime /usr/local/bin/qoder-runtime

# claude-mem lifecycle hooks (memory capture, fleet-local). The two script files come from the same
# pinned tag deploy/claude-mem/Dockerfile clones, so the hook client and the worker cannot drift.
#
# Why these two files. `plugin/scripts/qoder-hook-launcher.cjs` — what upstream's own qoder
# manifest runs — spawns worker-service.cjs (5.4 MB) and refuses to start unless the whole
# plugin/node_modules closure (better-auth, ajv, tree-sitter, sharp) is installed: that is a
# database owner, not a hook client. `hook-service.cjs` is built from src/cli/hook-entry.ts for
# exactly this job ("thin entry for `claude-mem hook <platform> <event>` … the same function
# worker-service.ts runs for `hook`"). It still needs **bun**, not node: it requires `bun:sqlite`
# at module load, so `node hook-service.cjs` dies with MODULE_NOT_FOUND before it reads stdin.
# Hence bun-runner.js, which locates bun and runs the bundle under it, and hence bun itself.
#
# bun arrives by COPY from the official pinned image rather than `curl | bash` from bun.sh: that
# installer needs unzip, which this runtime has no other use for (measured: the curl path fails the
# build with "error: unzip is required to install bun"). The single binary at /usr/local/bin/bun is
# one of the paths bun-runner.js searches, so no PATH or BUN_* env is needed to find it.
#
# No credential is baked here. The hook reads CLAUDE_MEM_WORKER_{HOST,PORT} +
# CLAUDE_MEM_WORKER_INGEST_TOKEN from the Harness env, where the token is the inert egress
# placeholder; kagent's EgressPolicy substitutes the tenant's guard token on that one origin.
# The manifest omits PreToolUse: that hook is a network hop inside the metered stream window on
# every tool call.
ARG CLAUDE_MEM_VERSION=v17.1.1
RUN git clone --depth 1 --branch "${CLAUDE_MEM_VERSION}" \
      https://github.com/thedotmack/claude-mem.git /tmp/claude-mem \
 && mkdir -p /opt/claude-mem/scripts \
 && cp /tmp/claude-mem/plugin/scripts/hook-service.cjs \
      /tmp/claude-mem/plugin/scripts/bun-runner.js /opt/claude-mem/scripts/ \
 && rm -rf /tmp/claude-mem \
 && mkdir -p /data/.qoder/hooks \
 && chown -R 65532:65532 /data /opt/claude-mem
COPY --from=claude-mem-bun /usr/local/bin/bun /usr/local/bin/bun
COPY harness/qoder/claude-mem/hooks.json /data/.qoder/hooks/hooks.json

USER 65532:65532
WORKDIR /data
EXPOSE 80 8081

LABEL org.opencontainers.image.source="https://github.com/niravshah2705/symphony"
LABEL org.opencontainers.image.description="Software Factory Qoder (qodercli) experimental native harness runtime"
LABEL org.opencontainers.image.version="${RUNTIME_VERSION}"

ENTRYPOINT ["/usr/local/bin/qoder-runtime"]
