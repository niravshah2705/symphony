# deepseek-2 — DSH BYO reference harness (kagent-dev/byo-ext)

Runtime key: `deepseek-2` (see `go/harness/runtime-images.csv`). This image runs
the **BYO reference harness** contributed upstream in
[kagent-dev/byo-ext PR #2](https://github.com/kagent-dev/byo-ext/pull/2)
("Add DeepSeek Harness", Apache-2.0), in contrast to the `deepseek` row, which
runs our own native ADK-bridge port of the same `@deepseek-ai/dsh` CLI.

- `byo/` — vendored `harnesses/deepseek/` from byo-ext at upstream head
  `19771c8ff389fffb920ee444d17dc1940ea63cb5`, ported to the kagent **v1.0.0** Go
  module (`github.com/kagent-dev/kagent/go v0.0.0-20261109152041-a08cde76ad64`).
- `shim/` — small bootstrap shim (ours, not upstream) that keeps the PR-era
  adapter contract working against the kagent 1.0.0 controller.
- The image pins `@deepseek-ai/dsh` to **0.2.0-rc.2** via the vendored
  `package.json`/`package-lock.json` (the same version the upstream PR pins);
  `RUNTIME_VERSION` from the CSV is asserted against `dsh --version` at build time.

## What the port to kagent v1.0.0 changed

`byo/` (upstream `internal/` + `cmd/`) is byte-identical to the PR except
`go.mod`/`go.sum` and `internal/config/{config.go,config_test.go}`:

1. The `github.com/kagent-dev/kagent/go/api/adk` alias package was deleted in
   1.0.0. Types moved to the generated protos (`configv1.ADKConfig`,
   `ADKAgentConfig`, `ADKRuntimeConfig`, `ADKOpenAI`) and
   `kagentconfig.Unmarshal` (`go/adk/pkg/config`) for the strict
   protojson+protovalidate decode.
2. `ADKAgentConfig.Network` no longer exists, so it dropped out of the
   unsupported-fields guard.

## Why the shim exists (identity/bootstrap drift)

The adapter pins its boot to the pre-1.0.0 env contract
(`KAGENT_CONFIG_JSON` / `KAGENT_AGENT_CARD_JSON`) and the pre-1.0.0 ADK taskstore
identity header. kagent 1.0.0 delivers config via `KAGENT_BOOTSTRAP_JSON` +
`BootstrapService` gRPC instead, and its taskstore authenticates only through
`runtimeauth.Session` — the old `X-Kagent-*` identity path is gone, so no
file/env synthesis can revive it. `shim/` therefore:

1. reads the bootstrap descriptor (or the durable bundle cache at
   `/data/kagent/bootstrap/bundle.pb` — snapshot restores have egress policies
   that only mint the bootstrap audience, so the cache is required),
2. fetches the bundle over gRPC (bearer placeholder header so the actor egress
   gateway injects the Actor JWT), verifies format version, revision and SHA-256
   digest,
3. re-encodes the config through the **pinned** `configv1.ADKConfig` with
   `DiscardUnknown` — fields added after this pin drop silently instead of
   failing the adapter's strict parse,
4. sets the legacy env vars and `exec`s the adapter.

## Building

```bash
docker build -f go/harness/deepseek-2/Dockerfile \
  --build-arg RUNTIME_VERSION=0.2.0-rc.2 go
```

CI builds it from the CSV row via `.github/workflows/build-runtime-images.yml`.

## Running on a kagent runtime

`ENTRYPOINT ["dsh-shim","kagent-dsh-byo"]`. On deployments where the control
plane mounts `/data` root-owned (substrate actors), pass
`-data-dir /data/actor` as the container arg, e.g.
`["/usr/local/bin/dsh-shim","/usr/local/bin/kagent-dsh-byo","-data-dir","/data/actor"]`.
Scope limits inherited from the upstream harness: root agent only, Streamable
HTTP MCP servers whole (no tool selection/forwarded headers), chatCompletions
OpenAI-compatible models with gateway-injected credentials, no token
propagation, no kagent skills/plugins/subagents.
