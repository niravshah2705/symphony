# OpenCode (opencode) native harness runtime image.
# EXPERIMENTAL — published via go/harness/runtime-images.csv, and mounted in-cluster as a kagent
# `byo` Harness: there is no upstream `spec.opencode` key, so no controller translator compiles it.
# Build context is the module root:  docker build -f go/harness/opencode/Dockerfile go
#   --build-arg RUNTIME_VERSION=1.19.6
# The adapter generates opencode.json at boot: one OpenAI-compatible provider whose baseURL and key
# are {env:…} references to the tenant LiteLLM, with an inert key the EgressPolicy replaces.
ARG BASE_IMAGE_REGISTRY=cgr.dev
ARG BUILDPLATFORM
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
    go build -trimpath -o /opencode-runtime ./harness/opencode/cmd

FROM node:22-slim
ARG RUNTIME_VERSION=1.19.6
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git curl \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g opencode-ai@${RUNTIME_VERSION} \
    && groupadd --system -g 65532 runtime \
    && useradd --system --uid 65532 --gid runtime --home-dir /data --shell /usr/sbin/nologin runtime \
    && mkdir -p /data/adapter /data/opencode /data/workspace \
    && chown -R 65532:65532 /data

COPY --from=builder /opencode-runtime /usr/local/bin/opencode-runtime

USER 65532:65532
WORKDIR /data
EXPOSE 80 8081

LABEL org.opencontainers.image.source="https://github.com/niravshah2705/symphony"
LABEL org.opencontainers.image.description="Software Factory OpenCode (opencode) experimental native harness runtime"
LABEL org.opencontainers.image.version="${RUNTIME_VERSION}"

ENTRYPOINT ["/usr/local/bin/opencode-runtime"]
