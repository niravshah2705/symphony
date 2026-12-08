# Native harness runtime images

This repo builds and publishes four **native agent-harness runtime images** to
`ghcr.io`, modeled on [kagent](https://github.com/kagent-dev/kagent)'s
`go/harness/` (vendored at commit `29aaacdb`, module retitled to
`github.com/niravshah2705/symphony/go`). Each image runs a small Go adapter that
launches the vendor CLI as a subprocess, translates its output into the shared
Harness runtime event model, and serves it over a private A2A endpoint.

These images are **standalone artifacts**. They are *not* wired into the fleet's
own `deploy/gcp/Dockerfile.coder` or the GCP Artifact Registry pipeline — that is
intentional. Integrating them behind `substratePlannerImage` /
`harness-catalog.json` is a separate effort.

> **Experimental, published and mounted.** Three additional harness scaffolds —
> `opencode`, `gemini`, `qoder` — now have a single `current: true` row each in
> `go/harness/runtime-images.csv`, so `build-runtime-images.yml` resolves, preflights and publishes their
> images, and `scripts/verify-runtime-images.sh` knows their upstream feeds (`resolve_url`). Each pins a
> real, resolvable CLI release (opencode-ai, @google/gemini-cli, @qoder-ai/qodercli) and asserts it at
> runtime (`StrictVersion: true`). What none of them has is the upstream half of the path: no kagent CRD
> `spec.<runtime>` key, and no controller translator to compile one. So they reach the cluster through the
> `byo` door below, and each is gated by two independent things — whether its own `config` package can read
> an ADK bundle, and whether the digest fleet-local pins was built from a commit that carries that reader.
>
> **Seven runtimes share a generic door.** `qoder-runtime`, `deepagent-runtime`, `deepseek-runtime`,
> `opencode-runtime` and `gemini-runtime` — plus the two kagent-owned claude/codex images fleet-local pins
> — are mounted in-cluster as a kagent `byo` Harness with `workload.image` + `workload.command`, without
> waiting for a `spec.<runtime>` CRD key or a controller translator. On that path `strict_version` is off — a
> BYO bundle cannot assert the image's CLI pin — and no translator exists, so nothing validates the
> Agent↔Harness wiring for it. `fleet-local` renders the BYO half from one list (`BYO_RUNTIMES` in
> `fleet-local/packages/shared/src/index.ts`). Three of them settle a turn today, `qoder`,
> `deepagent` and `opencode`; the rest are `experimental` in the catalog because no tenant has
> canaried a turn through them. Whether
> one boots at all is its `config.Load`: all of them compile `config.FromADK`, so an ADK bundle
> projects into the runtime's own config instead of failing at decode — `json: unknown field
> "runtime"` was the `gemini`, `pi`, `kilo` and `goose` symptom until their readers landed, and a pin
> built from an earlier commit still carries that failure. As OpenAI-compatible CLIs, every
> one of them except `qoder` dials the tenant's LiteLLM with the virtual key substituted by an
> `EgressPolicy` rather than a credential anyone compiles; since the per-harness-key change the
> substitution is per runtime — one policy `litellm-<runtime>` carrying Secret key
> `key-<runtime>`, each a distinct virtual key minted with `metadata.fleet_harness` so the
> billing callback can attribute spend without any header support from the CLI. Old tenants
> get the family from `fleet-local/scripts/fixes/t36-harness-keys.sh`. Per-turn
> `x-fleet-session-id` stamping is configured for `codex` (`env_http_headers`) and
> `opencode` (`{env:FLEET_SESSION_ID}` provider headers); the drivers of `deepagent`,
> `deepseek`, `gemini` and `qoder` export `FLEET_SESSION_ID`/`FLEET_HARNESS_ID` into the CLI
> environment, but no header-forwarding mechanism is proven for those CLIs (see
> `fleet-local/docs/TROUBLESHOOTING.md` item 32); `qoder` instead dials its own vendor cloud with
> a minted job token (that switch is `byoDialsTenantLitellm()` — one function, mirrored by
> `BYO_VENDOR_RUNTIMES` in `fleet-local/scripts/fixes/_catalog.sh`).
>
> **`pi`, `kilo` and `goose` were removed (2026-12-05).** Each had a measured provider fix, verified against
> its pinned CLI in the published image and a local OpenAI-compatible stub: `goose` needs `--provider openai`
> (with no provider it prints `error: No provider configured.` on stdout, which the stream parser then reads
> as its first event); `pi` needs a `models.json` under `PI_CODING_AGENT_DIR` plus `--provider fleet`, because
> `OPENROUTER_BASE_URL` is ignored and the left half of the bundle's model id is read as a built-in provider;
> `kilo` needs `kilo.json` under `KILO_CONFIG` **with** `KILO_DISABLE_PROJECT_CONFIG=1`, since a repo-local
> `kilo.json` wins over the generated one and can redirect the endpoint and its substituted credential. What
> they did not have was a tenant that needed them: three more Harness/ModelConfig/Agent triplets per tenant,
> all `experimental`, against a setup path that was getting slower. The knowledge is in the bullets above and
> the provider env names in `config.OwnsEnvironment` of the sibling packages; the code is in git history if a
> row is ever wanted again.

## Layout

| Path | What |
| --- | --- |
| `go/` | Vendored kagent Go module (shared `harness/runtime`, `claude`, `codex`, plus internal deps under `adk/`, `core/`, `pkg/`, `api/`) |
| `go/harness/deepagent/` | New port — runs the `deepagents-code` CLI (installed via `uv`) |
| `go/harness/deepseek/` | New port — runs the `dsh` CLI (installed via `npm -g`) |
| `go/harness/deepseek-2/` | Vendored kagent-dev/byo-ext DSH reference harness (PR #2 @ `19771c8`, kagent-1.0.0 port) + bootstrap shim — see its `README.md` |
| `go/harness/runtime-images.csv` | **Version manifest** — the source of truth for what gets built |
| `go/harness/<runtime>/Dockerfile` | Per-runtime multi-stage image build |
| `scripts/verify-runtime-images.sh` | CSV preflight (resolvability + checksum report) |
| `.github/workflows/build-runtime-images.yml` | Publishes to ghcr from `main`; a PR run only validates the rows |
| `go/LICENSE.kagent` | Upstream Apache-2.0 license for the vendored code |

## Images and tags

`current: true` rows also get a `:latest` tag; every row gets its `:<version>` tag.

| Runtime | Image | Backed by |
| --- | --- | --- |
| claude | `ghcr.io/niravshah2705/symphony/claude-runtime` | `@anthropic-ai/claude-code` CLI (musl binary, sha256-pinned) |
| codex | `ghcr.io/niravshah2705/symphony/codex-runtime` | `openai/codex` `rust-v*` release (musl tarball, sha256-pinned) |
| deepagent | `ghcr.io/niravshah2705/symphony/deepagent-runtime` | PyPI `deepagents-code` (uv tool install; glibc base — see below) |
| deepseek | `ghcr.io/niravshah2705/symphony/deepseek-runtime` | npm `@deepseek-ai/dsh` (global install; glibc base for native deps) |
| deepseek-2 | `ghcr.io/niravshah2705/symphony/deepseek-2-runtime` | byo-ext PR #2 reference harness + shim (vendored under `go/harness/deepseek-2/`), `@deepseek-ai/dsh` pinned via the lockfile (`npm ci --ignore-scripts`); image-only — not yet a fleet-local BYO runtime |
| opencode | `ghcr.io/niravshah2705/symphony/opencode-runtime` | npm `opencode-ai` (global install; node:22-slim base) |
| gemini | `ghcr.io/niravshah2705/symphony/gemini-runtime` | npm `@google/gemini-cli` (global install; node:22-slim base) |
| qoder | `ghcr.io/niravshah2705/symphony/qoder-runtime` | npm `@qoder-ai/qodercli` (global install; provides the `qodercli` bin) + the claude-mem hook client (`/opt/claude-mem/scripts`, bun, `/data/.qoder/hooks/hooks.json`) — see [HARNESS_CAPABILITY_MATRIX.md §6](./HARNESS_CAPABILITY_MATRIX.md#6-cross-session-memory-claude-mem-per-harness) |

The manifest carries **one `current: true` row per runtime and no retained older release** (2026-12-05).
The `current` + 1 old row shape was dropped: the demoted rows existed to be repinned for rollback, and every
rollback so far was a repin to a digest, not to a version tag — so an unpublished older row was a build CI
had to keep resolving and nothing could use.

`current` is a *tagging* flag, so a rotation moves two rows: the new current row
(builds `:<version>` + `:latest`) and the demoted one (its `current` flipped to
`false`). Both are rebuilt — republishing the demoted row without `:latest` is
the cheap way to keep `:latest` pointing at exactly one digest, and two builds
beats rebuilding every retained tag.

## What gets rebuilt

| Change | Rows published |
| --- | --- |
| `runtime-images.csv` on a PR | none — the run resolves, preflights and reports the rows it *would* publish |
| `runtime-images.csv` merged to `main` | only rows whose version, checksums or `current` moved |
| a `Dockerfile` or the workflow itself | the whole manifest (18) — the recipe changed for every image |
| anything else on `main` | nothing (the workflow does not trigger) |
| `workflow_dispatch`, `rebuild: all` | the whole manifest, or one runtime if `runtime` is set |
| `workflow_dispatch`, `rebuild: changed` | rows that moved versus the previous commit |

Two consequences worth knowing:

- **Only `main` publishes.** A branch push no longer builds and pushes images, so
  a PR does not consume ~30 minutes of runner time or repoint a tag that the
  merged branch is about to change.
- **A Go adapter change rebuilds nothing by itself.** The manifest drives the
  matrix, and the adapter is not a manifest row — after landing one, run
  `workflow_dispatch` with `rebuild: all`. The buildx cache is scoped per runtime
  (`scope=runtime-<name>`), so that run reuses the compiled adapter layer rather
  than starting cold, and a version rotation reuses it too.
- **A `workflow_dispatch` builds the source of the ref you select.** That is the
  only way to publish an image carrying Go code that is not on `main` yet: dispatch
  `rebuild: all` with `runtime=<name>` on the branch, re-pin the digest it publishes
  in `fleet-local/deploy/bff/configmap.yaml`, then merge. Dispatching on `main`
  *before* the merge instead builds the adapter that is not landed yet, and the
  pinned digest quietly lacks it.

## Rotating versions (the normal workflow)

1. Edit `go/harness/runtime-images.csv` — the convention is **`current` + 1 old row** per runtime:
   - bump the `current: true` row's version to the new release (drop it to `false`
     to retain it as the one previous release),
   - keep at most one `current: false` row (the last release); drop any older ones,
   - for **claude/codex**, fill `amd64_sha256` / `arm64_sha256` (see below). For
     deepagent/deepseek and the six scaffolds the checksum columns stay empty
     (uv/npm resolve integrity, and their Dockerfiles take no such build arg).
2. Run the preflight:
   ```bash
   scripts/verify-runtime-images.sh           # checks every version still resolves
   scripts/verify-runtime-images.sh --hash    # also downloads and prints the CLI shas
   ```
   Use the `--hash` output to populate the claude/codex checksum columns. CI runs
   the same check with `--selected <file>` limited to the rows it is about to
   publish, so a stale row in an unrelated runtime reports as a `WARN` instead of
   blocking your bump — but a stale row **in** the selection fails the run.
3. Commit + open a PR. The workflow resolves and validates those rows and posts
   the selection to the run summary, publishing nothing.
4. Merge. The `main` run rebuilds only the rows that moved and pushes them to ghcr
   (`linux/amd64` + `linux/arm64`).

## Checksum policy

- If a claude/codex row has **both** checksums, the image build verifies the
  download with `sha256sum -c` and fails on mismatch.
- If a checksum column is **empty**, the Dockerfile prints a warning and skips the
  integrity check (so CI never hard-fails on an unfilled row). Pin the shas as
  soon as you can — `verify-runtime-images.sh --hash` makes that a one-liner.

## Building locally

```bash
# single arch, quick check of one runtime at a pinned version
docker build -f go/harness/claude/Dockerfile \
  --build-arg RUNTIME_VERSION=2.1.334 --platform linux/amd64 \
  -t claude-runtime:local go

# multi-arch (needs buildx + qemu)
docker buildx build -f go/harness/deepagent/Dockerfile \
  --platform linux/amd64,linux/arm64 --build-arg RUNTIME_VERSION=0.2.9 \
  -t deepagent-runtime:local go
```

The build **context is `go/`** (the module root), not the repo root.

The entrypoint accepts `--check` to validate config + the pinned CLI version and
exit, e.g. `docker run --rm claude-runtime:local --check`.

## Notes / caveats

- **Only the deepagent driver is a bounded passthrough.** `deepagents-code` 0.2.9
  writes no machine-readable agent event stream: `--json` covers the subcommands
  (`agents`/`threads`/`doctor`), `-n --json` still prints its status lines to
  stdout, and the two real event seams are the hooks-v2 descriptor and `--acp`.
  So that driver emits each stdout line as a text delta and maps the exit status
  to success/failure.
- **Every other runtime maps its CLI's own event protocol.** `claude`/`qoder` use
  Claude Code stream-JSON, and `codex` uses App Server JSON-RPC; the rest use
  their CLI's documented JSONL: `gemini --output-format stream-json`,
  `opencode run --format json`, `dsh --profile headless --json`.
  The parsers live in one place, `go/harness/internal/agentstream`, so a runtime
  produces `execute_tool` spans and token usage instead of an undifferentiated
  block of text. Each dialect's limits are stated there: gemini reports
  tokens once per run (usage, not a chat span), opencode and dsh never name
  the model on the stream, and opencode writes no terminal event, so the end
  of the stream settles the turn.
- **Thinking is a separate event, never folded into the answer.** A dialect that
  sees the CLI report a thinking block emits `EventReasoning`, which the shared
  executor streams as its own artifact run of text parts marked
  `kagent.dev/a2a/thought` — the marker the BFF and the SPA's "Thinking…" row
  read. `dsh`'s `thinking` and opencode's `reasoning` part carry text today;
  the claude dialect — the vocabulary the `claude` and `qoder` drivers both read —
  carries it on `content_block_delta` with a `thinking_delta`,
  and, for a run that streams no partial messages, as a `thinking` block restated
  inside the `assistant` envelope — the two halves are deduplicated so a block is
  reported once, and a `redacted_thinking` block stays the token count it always
  was. The codex
  driver reports thinking only as a token count, and gemini reports neither. opencode
  additionally has to be asked: `run --thinking` is what projects the
  block into the stream, and without it a turn still counts reasoning tokens on
  `step_finish` while emitting no reasoning event, so the driver passes it. A
  driver that suppresses the answer's text cannot pick up thinking by accident,
  because the two arrive on different sink methods.
- **Unattended tool approval is deliberate and widened on purpose.** These runs are
  headless inside the gVisor sandbox, with no one to answer a tool prompt, so the
  driver passes `--permission-mode bypass_permissions` (qoder, when its ask list is
  explicitly emptied — see the next bullet),
  `--approval-mode yolo` (gemini), `--auto` (opencode),
  and `--permission-mode danger-full-access` (dsh).
  Without one of these, every tool the agent reaches for is declined rather than
  executed. The claude harness makes the same choice with
  `--dangerously-skip-permissions`.
- **`qoder` is the one runtime that can be attended, and by default it is.** `QODER_ASK_TOOLS` — a
  comma-separated list of qodercli permission rules, read by `qoder/config.ApplyEnvironment` and
  rendered by the tenant values onto the qoder harness env as a plain `value` (the harness env
  carries no credential and gets no `valueFrom`; the ask list is a policy knob) — switches the turn
  from bypass mode to `--permission-mode default --permission-prompt-tool stdio`, and the driver
  answers the CLI's `control_request` from the A2A client's approval or `AskUserQuestion` answer.
  The default is `AskUserQuestion`: `config.ts` names it so a normal render carries that rule, a
  harness that receives no such env applies the same built-in default, and an explicitly empty value
  is the operator's unattended opt-out. The pause lives in the CLI process, so it is not a
  `runtime.PendingTurn` park and a mid-ask Actor restart loses the turn: two measured facts say so.
  `deferred_tool_use` appears in the CLI's own schema as one untyped optional field with nothing in
  the bundle producing it, so there is no deferral record to replay, and the CLI rejects
  `--permission-prompt-tool stdio` together with `--input-format stream-json`, so an attended
  process cannot be resumed by feeding it a stored `tool_result`. What remains is `live` in the
  catalog: `HITL_CAPABLE_RUNTIMES` lets a qoder row claim the live tier only, and a resume after the
  process is reaped is refused (`runtime.ErrSessionAbandoned`) rather than paid for with a model turn
  the human never saw.
- **The boot-time version probe must not consume the wake window.** A Harness actor boots on
  restore with a `wakeup_probe` against `:8081/readyz` that expires in 30 seconds, so a Node CLI
  that starts slowly must not make the harness exit: `qoder`'s `Validate` bounds the probe
  (`versionProbeBudget`, plus a `WaitDelay` so the deadline actually holds — killing a shell leaves
  a grandchild holding the output pipe and `CombinedOutput` would block past it) and reports an
  expired probe as `driver.ErrProbeInterrupted`. The executor treats that sentinel as advisory when
  the configuration is non-strict: it logs and continues to the listener, because a BYO Harness
  pins its CLI in the image rather than in the bundle and the first turn runs the same CLI anyway.
  A strict-pinned version, or any other probe failure, still fails the boot. Without this, kagent
  reports a merely slow sandbox as a refused turn (`input was not accepted; retry after the session
  becomes available`) and a parked ask cannot be answered at all.
- **deepagent and deepseek use glibc bases, alpine is not an option for them.**
  `deepagents-code` depends on `langgraph-checkpoint-sqlite` → `sqlite-vec`, which
  publishes manylinux/mac/win wheels and **no musl wheel**, so `uv tool install`
  cannot resolve on alpine in either architecture (`python:3.14-slim`, matching the
  CLI's own `>=3.14,<3.15` floor). `dsh` pulls native node modules (`koffi`,
  `node-pty`) that don't build cleanly on musl (`node:22-slim`). Only claude and
  codex stay on the musl base, because their vendors ship prebuilt musl binaries.
- `npm install -g --allow-scripts=…` is kept verbatim; native-module postinstall
  steps run by default with npm.
- **The manifest is data-only.** Every non-empty line after the header is a row,
  so a `# comment` becomes a row with an empty `dockerfile` and the plan job fails
  naming it (`row # …: is not a file`). Blank lines are fine; notes about a
  rotation belong in the PR, not the CSV.
