# Native Harness runtimes

This directory contains the Actor-side runtimes for native agent harnesses.
Each runtime receives compiler-owned configuration, runs its native agent
process, and translates native events into the shared runtime event model. The
shared A2A executor then exposes those events through Kagent's private A2A
endpoint.

Controller-side compilation for the **native-full** runtimes does not live here. It is under
[`core/internal/translator`](../core/internal/translator), where Kubernetes resources are
resolved into an immutable runtime revision and a versioned harness config. Note: the translator
packages are not vendored into every checkout. The `scaffold-experimental` runtimes below have
no controller translator and no `spec.<runtime>` key of their own — fleet-local mounts each one
as a `byo` Harness, so the half that decides whether it boots is its own `config` package, not
the controller.

## Request flow

```text
Harness + AgentTemplate
        |
        v
core/internal/translator/{claude,codex}   controller-side compilation
        |
        v
Bootstrap bundle + environment    immutable Actor inputs
        |
        v
harness/{claude,codex}/cmd         process entrypoint
        |
        v
internal/adapter -> internal/driver
        |
        v
runtime events -> runtime/a2a      private A2A task stream
```

## Layout

| Path | Responsibility |
| --- | --- |
| [`claude`](claude/README.md) | Claude Code configuration, materialization, process protocol, and image |
| [`codex`](codex/README.md) | Codex App Server configuration, JSON-RPC driver, and image |
| [`opencode`](opencode), [`gemini`](gemini), [`qoder`](qoder), [`deepseek`](deepseek) | **experimental** — stream-mapped drivers: each runs its CLI headless and maps that CLI's own JSONL event stream onto the runtime event model, so a turn yields tool and usage events rather than text alone (see [`internal/agentstream`](internal/agentstream)). Now **published** in `runtime-images.csv` (one pinned `current` version each, `StrictVersion` asserted against the installed CLI), so the images build and version-check. None has an upstream kagent CRD `spec.<runtime>` key or a controller translator: fleet-local mounts each as a `byo` Harness, so the bundle arrives as an ADK document, and each package's `config.Load` reads it — strict native schema first, `config.FromADK` when the document is unambiguously ADK-shaped. What a runtime can then *do* with the tenant LiteLLM is per-runtime; see [`docs/HARNESS_CAPABILITY_MATRIX.md`](../../docs/HARNESS_CAPABILITY_MATRIX.md). `pi`, `kilo` and `goose` were removed (2026-12-05): each had a wire-provided provider fix, and the tenant objects their rows added cost more setup time than the coverage was worth |
| [`deepagent`](deepagent) | **experimental** — the one bounded stdout-passthrough driver left: `deepagents-code` 0.2.9 has no machine-readable agent event stream to map. |
| [`internal/adkconfig`](internal/adkconfig) | The `kagent/config/v1` document a `byo` Harness is handed: `IsDocument` type probe, lenient `Decode`, and nil-safe projections — what an unmanaged runtime compiles its own config from |
| [`internal/agentstream`](internal/agentstream) | One parser per CLI event dialect (`claude`/`qoder`, `gemini`, `opencode`, `deepseek`), emitting the normalized runtime events; shared by every stream-mapped driver |
| [`internal/attachments`](internal/attachments) | Where a turn's uploaded files land: one workspace-relative directory, a sanitised name, and the prompt block that names the path |
| [`internal/attachmentstest`](internal/attachmentstest) | The per-driver check that a driver declaring attachment support actually routes its turn through `attachments.Prepare` |
| [`runtime/runtime.go`](runtime/runtime.go) | Public runtime-neutral turn, event, sink, and outcome model |
| [`runtime/a2a`](runtime/a2a) | Serializes Actor execution and maps runtime events to upstream A2A events |
| [`runtime/continuation`](runtime/continuation) | Atomically persists the one native continuation ID owned by an Actor |
| [`internal/utils`](internal/utils) | Bounded diagnostic capture, private-file materialization, and process-group signaling |

The native runtimes deliberately share only mechanisms. Claude- or
Codex-specific configuration and protocol behavior stays in the owning
harness.

## Runtime state

`DurableDir` contains private state that must survive Actor replacement and
snapshot restore, including the native continuation ID and native runtime home.
Ephemeral credentials and generated files that should not enter snapshots must
remain outside it. The utilities under `internal/utils` enforce restrictive
permissions and atomic replacement for private files.

Upstream A2A owns public tasks, contexts, history, and streaming semantics. A
native continuation ID is private Actor state; it is not a second public session
model.

## Attached file contract

A turn can carry files. The shared executor puts them on
`runtime.Turn.Attachments` and asks the runner `SupportsAttachments()`; a driver
that answers yes is a driver that places them, so its `Run` begins with
`attachments.Prepare(workspace, turn)` and uses the returned prompt wherever the
prompt travels — stdin, argv, or a stream-JSON message. Preparation names each
file by its workspace-relative path, and the agent reaches it with its own tools:
no driver passes a CLI attachment flag, because the pinned image's option surface
is not what a laptop's current CLI offers.

A driver without a filesystem the agent can read omits the method and the
executor describes the upload in the prompt instead, so the limit is visible in
the answer rather than hidden by a reply that ignored it. `internal/attachmentstest`
is the guard for the opposite failure: support declared, bytes never written.

## Human-in-the-loop runtime contract

A native driver returns ordinary completion or failure through
`runtime.Outcome`. When the native process instead pauses for approval or user
input, the outcome contains a `runtime.PendingTurn`:

```go
type PendingTurn interface {
        Request() InputRequest
        Resume(context.Context, InputResponse, EventSink) (Outcome, error)
        Cancel(context.Context, ModelCallSink) error
}
```

The handle owns the live native process or session. The shared A2A executor
keeps it while the task is `input-required`, then calls either `Resume` with the
validated response or `Cancel`. A resumed process can return another pending
handle for sequential questions.

The executor also serializes access to the Actor's one native conversation. Its
state is either active, parked on a `PendingTurn`, canceling that handle, or
idle. Drivers therefore implement native protocol and process cleanup without
maintaining a second global parked-task state.

## Development

From `go/`, run the focused unit tests with:

```bash
go test ./harness/...
```

The root Makefile builds the runtime images with `make build-claude-harness`
and `make build-codex-harness`.
