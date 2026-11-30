# Native Harness runtimes

This directory contains the Actor-side runtimes for native agent harnesses.
Each runtime receives compiler-owned configuration, runs its native agent
process, and translates native events into the shared runtime event model. The
shared A2A executor then exposes those events through Kagent's private A2A
endpoint.

Controller-side compilation for the **native-full** runtimes does not live here. It is under
[`core/internal/translator`](../core/internal/translator), where Kubernetes resources are
resolved into an immutable runtime revision and a versioned harness config. Note: the translator
packages are not vendored into every checkout; the `scaffold-experimental` runtimes below have
no controller translator and no published image — they compile and unit-test only.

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
| [`opencode`](opencode), [`gemini`](gemini), [`pi`](pi), [`qoder`](qoder), [`kilo`](kilo), [`goose`](goose), [`deepseek`](deepseek) | **experimental** — stream-mapped drivers: each runs its CLI headless and maps that CLI's own JSONL event stream onto the runtime event model, so a turn yields tool and usage events rather than text alone (see [`internal/agentstream`](internal/agentstream)). Now **published** in `runtime-images.csv` (one pinned `current` version each, `StrictVersion` asserted against the installed CLI), so the images build and version-check. They still have **no controller translator and no upstream kagent CRD `spec.<runtime>` key**, so they **cannot run in-cluster yet** — except `qoder`, which speaks the ADK `byo` bootstrap. See [`docs/HARNESS_CAPABILITY_MATRIX.md`](../../docs/HARNESS_CAPABILITY_MATRIX.md) |
| [`deepagent`](deepagent) | **experimental** — the one bounded stdout-passthrough driver left: `deepagents-code` 0.2.9 has no machine-readable agent event stream to map. |
| [`internal/agentstream`](internal/agentstream) | One parser per CLI event dialect (`claude`/`qoder`, `gemini`, `pi`, `opencode`/`kilo`, `deepseek`, `goose`), emitting the normalized runtime events; shared by every stream-mapped driver |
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
