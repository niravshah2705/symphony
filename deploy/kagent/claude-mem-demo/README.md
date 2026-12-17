# KAgent × claude-mem substrate-isolation demo (fleet-local)

Three KAgents declared **as YAML**, in **two substrate environments**, sharing one
claude-mem service — and the second environment provably cannot recall the first's
customer.

| Env (atespace = namespace) | Agents | claude-mem project key |
|---|---|---|
| `demo-blue` | `intake`, `peer` | `fleet:demo-blue:custsvc` |
| `demo-green` | `outsider` | `fleet:demo-green:custsvc` |

## Why the isolation is real, not decorative

The claude-mem Service (`fleet-local/deploy/claude-mem/claude-mem.yaml`) exposes ONLY
its guard (:3124). The guard (`guard.mjs`) authenticates each caller with an HS256
token minted from `CLAUDE_MEM_GUARD_SECRET` and **rewrites `args.project` on every
memory tool call to the token's pinned project** — a caller cannot opt out, hop
projects, or name another tenant's key. Each demo namespace binds the same
RemoteMCPServer URL with a DIFFERENT Secret-backed token, so "which substrate
environment an agent belongs to" is exactly "which project its token pins".

## Prereqs

A fleet-local kind cluster with the substrate + kagent + claude-mem stack up
(`fleet-local/scripts/setup/s06-substrate.sh`, `s07-kagent.sh`,
`fleet-local/scripts/fixes/t33-claude-mem.sh`). Default context:
`kind-flexprice-local` (override with `--context` or `DEMO_KCTX`).

## Run

```bash
node scripts/kagent-claude-mem-demo.js   # full demo
node scripts/kagent-claude-mem-demo.js --skip-chat         # memory contract via guard only
node scripts/kagent-claude-mem-demo.js --delete            # teardown
```

The agents run on the **in-cluster LiteLLM**
(`http://litellm.litellm.svc.cluster.local:4000/v1`) with the free-tier OpenRouter
route `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`; the driver copies
`Secret/kagent/litellm-secrets` into both demo namespaces (the ModelConfig reads its
`LITELLM_MASTER_KEY` locally). The free tier is capped (50 req/day, reset 00:00 UTC)
and the same account's `claude-sonnet-4` route dies on the 402 token cap, so the demo
deliberately uses the free model.

> **Qoder BYO attempt (2026-12):** booting these agents on the Qoder runtime
> (`ghcr.io/niravshah2705/symphony/qoder-runtime`, qodercli **1.1.97**) does not work
> cluster-wide. That CLI version dropped the 1.1.92 openapi/center bearer exchange and
> signs `/algo` model calls locally from `QODER_PERSONAL_ACCESS_TOKEN`, so the
> substrate's gateway substitution fails with
> `403 {"code":"101","message":"Signature invalid"}`. The identical image passes in a
> plain pod, and live tenant qoder agents show the same failure — a runtime regression,
> not demo wiring. A BYO variant returns once a substitution-compatible qodercli (or an
> explicit PAT-passthrough decision) exists.

What it does, step by step:

1. **CHECK 1 — project key available**: derives `fleet:<env>:custsvc` for both envs,
   mints guard tokens with the cluster's live `CLAUDE_MEM_GUARD_SECRET` (via
   `guard.mjs` itself) and verifies each round-trip; a foreign-signed token is refused.
2. Applies `envs.yaml` (namespaces, ServiceAccounts, WorkerPools) and registers both
   namespaces in the substrate credential-provider `namespace-policy` ConfigMap —
   read-modify-write of the whole list, because a partial write silently deletes
   every other tenant's credential reads.
3. Mints the 24 h guard tokens into `Secret/mem-guard-token` per env and copies the
   LiteLLM key Secret, applies `agents-blue.yaml` +
   `agents-green.yaml` (ModelConfig / Harness / RemoteMCPServer /
   AgentTemplate / Agent), waits for Ready.
4. **Chat phase** over the kagent controller's A2A endpoint (port-forward
   `svc/kagent-controller 18083:8083`, unsigned trusted-proxy JWT — the same
   construction as `fleet-local/scripts/fixes/t28-claude-harness-probe.sh`):
   - `intake` receives the customer details and stores them (`save_memory`; the
     script verifies the row landed under the BLUE project and falls back to
     `--manual-save` through the guard if the model did not call the tool),
   - `peer` (same substrate env, same project key) is asked for them → must answer,
   - `outsider` (other substrate env, green key) is asked → must answer
     "I have no memory of that customer."
5. **CHECK 2 — download claude-mem per project**: reads the SQLite DB through the
   MCP container (`kubectl exec … sqlite3 -readonly -json /data/claude-mem.db`) —
   the only process-safe read path, since the worker owns writes — and asserts the
   green project holds no blue customer facts.
6. **CHECK 3 — display as md**: writes `out/fleet-demo-blue-custsvc.md` and
   `out/fleet-demo-green-custsvc.md` and prints them.

## Files

- `envs.yaml` — the two substrate environments (namespace + WorkerPool).
- `agents-blue.yaml` / `agents-green.yaml` — the three KAgents as four-CR sets.
- `out/*.md` (+ `out/*.token`) — generated per run; gitignored by convention here.

## Notes

- The `mem-guard-token` Secret is created by the driver script only, never carried
  in the YAML: tokens carry an expiry, act as the tenant boundary, and an
  `apply` of a placeholder Secret would overwrite the freshly minted one.
- After registering a new atespace in the credential-provider `namespace-policy`
  ConfigMap the driver restarts `deploy/k8s-credential-provider`: it loads the
  policy only at startup, so without the restart the actors' model calls fail
  with a 403 from LiteLLM (the sentinel key is forwarded unreplaced).
- Worker image `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0` matches the
  live tenant pools; the runtime build happens host-side into the golden snapshot.
- Teardown: `--delete` removes the namespaces, the namespace-policy entries, and
  `out/` (the claude-mem rows persist on the PVC, keyed by project).
