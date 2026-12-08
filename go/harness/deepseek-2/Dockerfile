# DeepSeek Harness (DSH) BYO reference-harness runtime image (byo-ext PR #2, kagent 1.0.0 port).
# Build context is the module root:  docker build -f go/harness/deepseek-2/Dockerfile go
# Pin the CLI release via the build arg (driven by go/harness/runtime-images.csv):
#   --build-arg RUNTIME_VERSION=0.2.0-rc.2
# byo/  = kagent-dev/byo-ext harnesses/deepseek @ 19771c8, ported to the kagent v1.0.0 Go module.
# shim/ = bootstrap shim translating KAGENT_BOOTSTRAP_JSON into the adapter's legacy env contract.
ARG BASE_IMAGE_REGISTRY=cgr.dev
FROM --platform=$BUILDPLATFORM ${BASE_IMAGE_REGISTRY}/chainguard/go:latest AS byo-builder
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY harness/deepseek-2/byo/go.mod harness/deepseek-2/byo/go.sum ./
RUN --mount=type=cache,target=/root/go/pkg/mod go mod download
COPY harness/deepseek-2/byo/ ./
RUN --mount=type=cache,target=/root/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build,rw \
    CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} \
    go build -trimpath -o /kagent-dsh-byo ./cmd

FROM --platform=$BUILDPLATFORM ${BASE_IMAGE_REGISTRY}/chainguard/go:latest AS shim-builder
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY harness/deepseek-2/shim/go.mod harness/deepseek-2/shim/go.sum ./
RUN --mount=type=cache,target=/root/go/pkg/mod go mod download
COPY harness/deepseek-2/shim/ ./
RUN --mount=type=cache,target=/root/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build,rw \
    CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} \
    go build -trimpath -o /dsh-shim .

FROM node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
ARG RUNTIME_VERSION=0.2.0-rc.2

ENV DEBIAN_FRONTEND=noninteractive \
    DSH_VERSION=${RUNTIME_VERSION}
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash bubblewrap ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/dsh
# npm ci installs exactly the vendored lockfile pin; the assertion below fails
# the build if RUNTIME_VERSION ever drifts from it.
COPY harness/deepseek-2/byo/package.json harness/deepseek-2/byo/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && ln -s /opt/dsh/node_modules/.bin/dsh /usr/local/bin/dsh \
    && dsh --version | grep -F "${RUNTIME_VERSION}" \
    && groupadd --gid 65532 kagent \
    && useradd --uid 65532 --gid 65532 --no-create-home --home-dir /data kagent \
    && mkdir -p /data/adapter /data/dsh/sessions /data/dsh/storages /data/workspace \
    && chown -R 65532:65532 /data

COPY --from=byo-builder /kagent-dsh-byo /usr/local/bin/kagent-dsh-byo
COPY --from=shim-builder /dsh-shim /usr/local/bin/dsh-shim

USER 65532:65532
WORKDIR /data/workspace
EXPOSE 80 8081

LABEL org.opencontainers.image.source="https://github.com/niravshah2705/symphony"
LABEL org.opencontainers.image.description="Software Factory DeepSeek Harness (DSH) BYO reference runtime (byo-ext, kagent 1.0.0)"
LABEL org.opencontainers.image.version="${RUNTIME_VERSION}"

ENTRYPOINT ["/usr/local/bin/dsh-shim", "/usr/local/bin/kagent-dsh-byo"]
