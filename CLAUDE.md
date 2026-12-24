# CLAUDE.md — AI agent guide for Software Factory

Orients an AI coding agent in this monorepo. Read it before changing code.

## 1. Read the map, then query the graphs — before grep/read

**Start with [`docs/code-graph/index.md`](./docs/code-graph/index.md).** It is an
auto-generated structural map — every function, class and test grouped into communities
with `file:line` locations and the key execution flows (ranked by criticality), one page
per community (e.g. `src-auth.md`, `agent-model.md`, `views-render.md`). Use it to find the
right module instead of reading the tree top-to-bottom. It is **gitignored local output**
and may not exist in a fresh clone — `npm run docs:code` rebuilds it. The map can lag the
code: trust the source, then regenerate.

Fallback order (fewest tokens, most precise first):

1. **code-review-graph (CRG)** — SQLite symbol graph (`CALLS`/`IMPORTS` edges + full-text
   search). For *"where is X"*, *"who calls X"*, *"what breaks if I change X"*. Run
   `search` first to get the exact qualified name, then the matching `query` kind — don't
   guess a kind and let it 0-result.
2. **graphify** — AST knowledge graph with community clustering (`graphify-out/`, built by
   `npm run graph:build`). On a CRG miss, for *"what connects A to B"*, *"what's in this
   subsystem"*, multi-hop neighborhoods.
3. **grep / read** — last resort, and for what the graphs don't index: config, logs, string
   literals, comments, generic YAML.

Both are **local, gitignored** indexes; `.githooks/post-commit` refreshes them in the
background. Build both with `npm run graph:build`; add `-- --clean` after large
renames/deletions (an incremental update won't retroactively re-parse unchanged files,
e.g. after a new grammar lands).

**Language coverage.** Both index Terraform (`.tf`/`.hcl`, e.g. `deploy/gcp/terraform/`) —
CRG via its bundled tree-sitter grammar pack (no extra install), graphify only with
`graphifyy>=0.9` **and** the `terraform` extra
(`uv tool install "graphifyy[terraform]"`); without it `.tf` silently contributes 0 nodes
(a `tree_sitter_hcl not installed` warning prints). Neither indexes generic YAML
(`.github/workflows/*.yml`, `compose.yaml`, k8s manifests) — GitHub Actions workflows stay
grep/read regardless of graph freshness.

### CRG command surface (copy as-is; don't `--help` your way to it)

```bash
# 1. find where a symbol/string is declared — start here, always
code-review-graph search "<term>" [--kind Function|Class|File|Type|Test] [--limit 10]

# 2. graph relationships — code-review-graph query <kind> <target>
callers_of <target>      # who calls this?
callees_of <target>      # what does this call?
imports_of <target>      # what does this file import?
importers_of <target>    # what imports this file/module?
children_of <target>     # subclasses / nested defs
inheritors_of <target>   # subclasses of a class
tests_for <target>       # tests covering this symbol
file_summary <target>    # all symbols in a file

# 3. blast radius of a change
code-review-graph impact --files <path> [--depth N]
```

`<target>` takes a bare name, qualified name, or file path. CRG's default JSON (full
`qualified_name`, `_hints.next_steps`, …) runs ~2.5× an equivalent grep match — cap
`--limit` and strip hints when scanning:

```bash
code-review-graph search "<term>" --limit 5 | jq -c '.results[] | {name,file_path,line_start}'
```

> **Known gap — Terraform variable *usage* is not an edge.** CRG indexes `.tf`
> declarations (`search` finds the definition site), but no query kind tracks `var.X`
> interpolation inside a resource. For "where is this variable used", skip straight to
> `grep -rn 'var\.<name>' deploy/`.

If the CRG MCP server is installed, its tools (`semantic_search_nodes_tool`,
`query_graph_tool`, `get_impact_radius_tool`, …) wrap this same CLI — same caveats. Only
if both CLI and MCP are unavailable, query the SQLite directly:

```bash
sqlite3 -box .code-review-graph/graph.db \
  "SELECT kind,name,file_path,line_start||'-'||line_end AS lines FROM nodes WHERE name='<Symbol>';"
```

**graphify** (CLI over `graphify-out/graph.json`): `graphify query "…" --budget 800`, `graphify path "<NodeA>" "<NodeB>"`,
`graphify explain "<Symbol>"`. Community report: `graphify-out/GRAPH_REPORT.md`.

## 2. What this is

**Software Factory** — a microservice-decomposed tool that manages Linear projects and
runs isolated planner + coder deep agents as Agent Substrate actors (gVisor on GKE) over a
shared library. npm workspaces: `packages/*` (shared libs, CLI) and `services/*` (gateway,
orchestrator, provisioner, org, settings, proxy). Product docs and setup live in
[`README.md`](./README.md).

The chat UI exists **once**. `fleet-local` is a second npm workspace whose SPA (`@fleet-local/spa`,
React + Vite + the fleet BFF) owns the transcript, composer, A2UI surfaces and the
[Context Inspector](./docs/CONTEXT_INSPECTOR.md); the platform page embeds it as
`/fleet-embed/fleet-embed.js` (`vite.embed.config.ts` → `public/fleet-embed/`) and mounts it **into a
shadow root** it supplies, with the host's Firebase token and origins passed in as options. Never
re-implement a fleet surface in `public/js/views/*`: build it in the SPA and mount it. Two hosts today
— the Fleet view, and (behind `window.__FLEET_AGENT_CHAT__`, dark by default) the `#/agent/conv_…`
conversation pane. The rules that keep the two identical (one shadow tree, one portal container
`__FLEET_PORTAL_ROOT__`, one theme observer, no `position: fixed`, no second Firebase app, teardown via
the route's `dispose()`) are pinned by `deploy/gcp/fleet-embed-hosting.test.js`, not by prose.

Telemetry has **two conveyances and one vocabulary**: fleet-local runs a three-Deployment
`otel-system` stack (collector + Jaeger + a hand-written Prometheus); GKE runs
`deploy/gcp/terraform-observability` (OTel collector, kube-prometheus-stack with Grafana as
code, Tempo, Loki, optional agentevals judge) on a dedicated tainted pool. **Metric names
are the shared contract — never invent one in a panel or a rule.**
[`docs/OBSERVABILITY_LOCAL_TO_GKE.md`](./docs/OBSERVABILITY_LOCAL_TO_GKE.md) is the parity
map and open-gap list; [`docs/SUBSTRATE_METRICS.md`](./docs/SUBSTRATE_METRICS.md) §4 is the
pushed-vs-scraped label rule (`exported_job` versus `service_name`). Per-turn **context**
telemetry is a third shape of the same rule: one writer-owned key set
(`packages/shared/src/agent/context-keys.js`) shared by the harness that writes it and the BFF
that reads it, and `null` never rendered as `0` —
[`docs/CONTEXT_INSPECTOR.md`](./docs/CONTEXT_INSPECTOR.md).

## 3. Egress isolation — hard invariants

Agents (orchestrator + substrate actors) must never hold a raw third-party credential
(GitHub / Linear / LLM) — model-generated code can read `process.env` and exfiltrate it.
An **egress proxy sidecar** (`services/proxy`) runs co-located with each agent runtime
(Cloud Run multi-container, shared loopback) and injects the real credential on every
outbound call.

- **Boundary.** `EGRESS_PROXY_URL` is set on every deployed agent workload — NOT the
  gateway. When set, `packages/shared/src/config.js` points every provider base URL at
  `${EGRESS_PROXY_URL}<prefix>` (`packages/shared/src/egress.js` = canonical
  prefix→upstream map) and the agent sends a **sentinel**; the sidecar strips it and
  injects the real credential. Unset is only for the trusted local direct-dev profile;
  cloud provisioning fails closed without the sidecar.
- **One resolution path.** The settings service is the single secret source. Customer keys
  are per-org and encrypted (GCP KMS envelope, `services/settings/app/crypto/`, vault doc
  `organizations/{org_id}/secrets/vault`); platform-**managed** keys are mounted on the
  settings service (`managed_provider_secrets`) and returned by the SAME resolver; a
  per-org managed-vs-customer selection picks which. The proxy resolves both S2S:
  `GET /internal/s2s/orgs/{org_id}/secrets` (per-tenant) or `/internal/s2s/managed-secrets`
  (shared stack), `X-Internal-Token`-gated. `store.js` `SECRET_ENV` is only the managed
  path for the **non-proxied gateway** + local dev; keep it aligned with settings
  `MANAGED_ENV`. The proxy has no `MANAGED_ENV` and forbids provider-key env fallback.
- **Never add a provider secret to an agent container's env.** The runtime provisioner
  clones ALL containers, so a sidecar on the shared service propagates to per-tenant stacks
  (`packages/shared/src/provisioning/containers.js`).
- **Two egress boundaries** ([`GLOSSARY.md`](./GLOSSARY.md) is canonical): the sidecar
  above, and **actor egress** — the substrate's own gateway, which reads per-org Secrets
  from `substrate-credentials` and substitutes outside the gVisor sandbox
  (`syncSubstrateSecrets`, `packages/shared-core/src/agent/substrate-runner.js`; RBAC
  `deploy/gcp/terraform-substrate-gke/substrate.tf`). Neither is the other's fallback.
  After the agentgateway seam (`/agentgw` in `packages/shared-core/src/egress.js`, upstream
  `agentgateway.tf`) the sidecar resolves only the org's *gateway virtual key*.

  | Workload | Holds |
  |---|---|
  | agent / actor container | the sentinel only |
  | egress proxy sidecar | the org's agentgateway (or LiteLLM) virtual key; provider keys it injects today |
  | agentgateway | the provider key (managed: LiteLLM master; customer: per-org Secret) |
  | actor egress (atenet-egress) | registry-pull + clone creds; `openrouter-api-key` retires once actor LLM egress is gateway-fronted |

  Never write a *fifth* place for a key — a credential in both `substrate-credentials` and
  the vault has two rotation paths and one audit gap.
- **Substrate ingress front is an internal VIP, not a public IP.** `substrate.tf:341-388`
  reserves `substrate-ip-internal` (`address_type = "INTERNAL"`, `SHARED_LOADBALANCER_VIP`,
  host 21 of the front carve) pinned via `EnvoyProxy.substrate-proxy-config`
  (`substrate.tf:457-500`); an `envoy-<ns>-<gateway>-<hash>` `10.10.0.21`-style `INTERNAL-IP` is intent, not
  drift. `substrate_front_internal` (default **true**) selects it; `substrate-ip` (old
  EXTERNAL) is rollback only. Only caller: `dispatchActorPrompt`
  (`packages/shared-core/src/agent/substrate-runner.js:159`). No HTTP-01 cert is possible
  (port-80 listener gone, and with it the parentRef that would break the *agentgateway*
  cert — `local.acme_solver_parent_refs`) and this root manages no Cloud DNS for the front,
  so the internal branch creates no `Certificate`: the hostname's DNS answer and TLS Secret
  `substrate-server-external-tls` (`ate-system`) are the operator's;
  `substrate_front_dns_tls_ready` (default **false**) asserts both before the external
  address is released. Renewal is manual; the existing Let's Encrypt Secret has no
  `ownerReferences`, survives the `Certificate` destroy and expires on its own date. Cloud
  Run callers of `SUBSTRATE_URL` must join the VPC (orchestrator, provisioner, admin —
  `substrate_vpc_egress_enabled`). Address fields are immutable: converting back is
  destroy-and-create. Design + rollback:
  [`docs/SUBSTRATE_INTERNAL_FRONT.md`](./docs/SUBSTRATE_INTERNAL_FRONT.md).
- **Egress decision records.** One structured line per request —
  `{prefix, upstreamHost, orgId, decision, statusClass, latencyMs, method}` in
  `services/proxy/src/proxy.js` — is what `fleet_egress_cred_unavailable` /
  `fleet_egress_no_route` count (`deploy/gcp/terraform/observability.tf`, gated on
  `LOG_FORMAT=json` in `local.common_env`). `DECISION_SEVERITY`, the Terraform filters and
  `deploy/gcp/observability-config.test.js` are ONE contract: a decision with no metric is
  unmonitored; a metric naming a decision never recorded alerts on nothing. Never log a
  header value, the sentinel, a resolved credential, a body or a full query string — the
  unmatched path is attacker-selected, so `prefix` is sanitised and truncated.
- **Substrate env is a capability, not a URL.** `deploy/gcp/terraform/substrate.tf` renders
  the `SUBSTRATE_*` map: orchestrator gets control plane + the actor-callback pair,
  provisioner control plane only, nobody else gets any. A per-tenant stack may give job
  runners the control-plane address (`SUBSTRATE_ALLOWED_ATESPACES` pins one space; its
  in-cluster Role reaches only that namespace), whereas the shared stack's identity spans
  tenants — there it would let model-generated code create/assign/delete actors in someone
  else's atespace. `SUBSTRATE_TOKEN` stays out of plaintext maps (an agent `env` would
  print it). Existence is
  `local.tenant_jobs_on = anytrue([provisioning_enabled, provisioner_enabled, environment_init_enabled])`
  (topic, subscription, provisioner service); `run.admin` / `pubsub.admin` /
  `cloudscheduler.admin` / `serviceAccountUser` stay behind `local.provisioning_on`, so
  login-time init never creates tenant stacks; `PROVISIONING_ENABLED` forwards the variable.
  The actor callback opens only when `substrate_actor_member` names a `serviceAccount:` or
  `principal://` identity: `substrate.tf` gates the four `SUBSTRATE_ACTOR_*` names and
  `iam.tf` creates the matching `run.invoker` binding from the same variable (env without
  binding = refused call; binding without env = open prompt endpoint).
  `deploy/gcp/substrate-env.test.js` holds both halves (emitted names vs `process.env`
  reads — a mismatch is silent either way) plus each gate's rendered shape.
- **SDK runtimes + Langfuse.** With `EGRESS_PROXY_URL`, deep-agent, native SDK runtimes
  (codex-sdk / claude-agent-sdk / antigravity) and the Langfuse OTLP sink (`/langfuse`,
  `basic-pair` auth from `langfusePublicKey` + `langfuseSecretKey`) are all proxied; no
  deployed direct-egress opt-out. Langfuse replaced LangSmith (nothing writes LangSmith
  traces; Analytics reads `GET /api/public/v2/observations`; legacy
  `/api/public/traces|observations|metrics` → `410`). Never put the pair in
  `OTEL_EXPORTER_OTLP_HEADERS` — a model-run `env` would print it; the span processor holds
  it in-process. GKE: fleet-local self-hosts v3 in kind;
  `deploy/gcp/terraform-observability/langfuse.tf` can self-host the same chart in `langfuse` ns
  (`langfuse_enabled` default false → hosted stays the default unless an operator repoints
  `langfuse_base_url`). Reused-store rules: `docs/LANGFUSE_LOCAL_TO_GKE.md` §5. **Two
  addresses, one install, and the choice is per consumer:** the chart's own ClusterIP
  (`langfuse_public_base_url`) is dialable only in-cluster — the fleet BFF and LiteLLM — while
  Cloud Run cannot reach it and needs the optional internal front (`langfuse_front_enabled`,
  default false → nothing is created; `langfuse_front_base_url`) on its own reserved
  INTERNAL `SHARED_LOADBALANCER_VIP` address, never the collector's. Setting
  `langfuse_enabled` is not a request to publish the trace store to the VPC. An
  `http://langfuse...` `langfuse_base_url` on the orchestrator is plaintext Basic auth across
  the subnet, so `pipeline.tf` preconditions it against `telemetry_vpc_egress_enabled` /
  `substrate_vpc_egress_enabled`; the **console never gets a front** — it stays a
  `kubectl port-forward`, and `langfuse-cloud.test.js` still refuses any Ingress/Gateway/
  HTTPRoute/Certificate naming langfuse. Two consumers share the base URL: the
  agent OTLP sink (`CONFIG.LANGFUSE.url`, proxied `/langfuse`, `Basic` built in-process)
  and Analytics REST (`Authorization: Basic`). One Secret Manager home
  (`langfuse-public-key` / `langfuse-secret-key`, seeded by `deploy/gcp/terraform`
  `extra_secret_ids`): `terraform-litellm` only *reads* them (no container of its own);
  `terraform-observability` MIRRORS both into `langfuse-stores` **by name**, never a `data`
  read (no values in state). Root inputs: `langfuse_environment`, `langfuse_service_name`
  (OTel `service.name`), `langfuse_base_url`, `langfuse_project_id` — the last two only
  when set. In `terraform-litellm`, `var.langfuse_host` has **no default and no in-cluster
  fallback** (`langfuse_logger` swallows export failures → guessed address = healthy probes
  + zero traces). Parity: [`docs/LANGFUSE_LOCAL_TO_GKE.md`](./docs/LANGFUSE_LOCAL_TO_GKE.md);
  invariants: `deploy/gcp/langfuse-cloud.test.js`.
- **Gateway stream tokens.** Deployed gateways receive only the HTTPS
  `STREAM_TOKEN_SERVICE_URL`; a standalone IAM-gated Cloud Run broker under its own service
  account is the only reader of `STREAM_TOKEN_SECRET` and exposes only mint/verify RPCs.
  Local dev uses the same broker entrypoint over loopback; `STREAM_TOKEN_PROXY_URL` is a
  temporary rollback input only.
- **LLM gateway flag — only `langsmith` is live.** `CONFIG.LLM_GATEWAY_MODES`
  (`packages/shared-core/src/config.js`) has one entry: the `litellm` app mode was removed
  (PR #406), so `normalizeLlmGatewayMode('litellm')` → `''` (runs direct); nothing sets
  `LITELLM_GATEWAY_ENABLED` (string survives only here and `docs/DEAD_CODE_AUDIT.md`).
  No `/litellm` prefix and no `LITELLM_PROXY_UPSTREAM`
  (`deploy/gcp/kagent-litellm-tenant.test.js:115-123` asserts a Cloud Run spec must not name
  it). LiteLLM is a **deployment** only: fleet-local per-tenant (`LITELLM_URL`,
  `fleet-local/deploy/charts/kagent-tenant/values.yaml:63-71`, `scripts/30-litellm.sh`) and
  GKE `deploy/gcp/terraform-litellm` (same chart/version, `litellm_reconcile` job) —
  producer of `litellm.litellm.svc.cluster.local:4000`; owns `shared-stores/fleet-postgres`
  (shared by LiteLLM + FlexPrice; `terraform-flexprice` sets
  `postgres.external.enabled: true` and reads `fleet-postgres-password`). Neither reads
  `X-AI-Fleet-Llm-Gateway`. Gaps: `docs/LITELLM_LOCAL_TO_GKE.md`. In-proxy content
  control: chat topic guardrail (`fleet-local/deploy/litellm/topic_guardrail.py`,
  `TOPIC_GUARDRAIL_*`, ships disabled + shadow; an `envVars` change needs the immutable
  `litellm-migrations` Job cleared — `fleet-local/docs/TROUBLESHOOTING.md` T-26).
  Re-enabling `litellm` = enum entry + gate + sidecar route + vault key.
  `langsmith` → `/llmgw` → `gateway.smith.langchain.com` (Bearer `langsmithGatewayApiKey`,
  per-org spend/rate caps keyed on the proxy-stamped `x-fleet-org-id`); gate
  `LLM_GATEWAY_ENABLED=true` else the header is dropped at ingestion. Threading:
  `request-context.js` → Pub/Sub field / `PipelineStart.request.llmGateway` → coder stage
  env `LLM_GATEWAY_FLAG` → `settings` passed to `resolveLlm` → descriptor
  `gateway: '<mode>'`. `wireModelId()` prefixes `provider/model` ON THE WIRE only and only
  for langsmith (LiteLLM matches `model_name` verbatim → entries must be the BARE id);
  `llm.model` stays bare for policy + snapshots — the flag changes ROUTING only, never
  model selection. Unflagged traffic is byte-identical. Scope: deepagent /
  claude-agent-sdk / codex-sdk (`api` shape — no ChatGPT backend surface); antigravity +
  local providers stay direct. Setup: `docs/LLM_GATEWAY.md`. Mode list in ONE place —
  `normalizeLlmGatewayMode()` / `llmGatewayMode()`, never a re-spelled `=== 'langsmith'`.
  Keep the THREE secret maps aligned when adding provider keys: settings `MANAGED_ENV`
  (managed only), store `SECRET_ENV` (local/non-proxied overlay, superset), vault
  `SECRET_KEYS` + `CUSTOMER_ONLY_SECRET_KEYS`.

## 4. Commands

```bash
npm start              # run all services (scripts/start-all.js)
npm test               # node --test unit suites
npm run test:e2e       # Playwright end-to-end
npm run docs:code      # regenerate the code-graph docs (docs/code-graph/)
npm run hooks:install  # enable the repo git hooks (core.hooksPath=.githooks)
npm run plugins:seed   # regenerate deploy/kagent/plugin-support.csv from the catalogs
npm run plugins:check  # matrix + plugins.csv/skills.csv vs the catalogs (also plugins:manifests:check)
```

Per-service guides live alongside the service (e.g.
[`services/org/CLAUDE.md`](./services/org/CLAUDE.md)) — read the relevant one before
changing that service.

Third-party agent-skill packs (Agent Plugins 1.0.0 bundles and standalone skills) are
tracked in [`docs/PLUGIN_SUPPORT_MATRIX.md`](./docs/PLUGIN_SUPPORT_MATRIX.md). The reviewed
source of truth is `packages/shared-core/src/agent/registry/{plugin,skill}-catalog.json`;
the publish manifests are `deploy/kagent/{plugins,skills}.csv`. The support matrix, the
committed four-CR kagent manifests and the OCI digests in them are all **generated** — edit
the catalog (or let CI stamp the digest), then run
`npm run plugins:seed && npm run plugins:manifests`, never the CSV or the YAML. A pack's
software requirement is a `RUN` line for the **harness runtime image**: the plugin artifact
is `FROM scratch` data with no shell, and `requirements.appliedTo` naming a plugin image is
rejected by the validator. A merge to main republishes **only the rows whose bytes moved** —
bundle builds are not byte-reproducible, so rebuilding an unchanged pack would rewrite its
committed manifest with a digest no source change produced.
`deploy/kagent/select-published-rows.py` owns that decision for both tracks (a moved row, a
change in that pack's own directory; a composer, the selector or the workflow rebuilds the
whole track; docs, catalogs, generators and tests rebuild nothing). Never special-case it in
a workflow.

## 5. Keeping the code map fresh

There is no docs gate any more: the `pre-commit` hook that regenerated `docs/code-graph/`
and blocked commits on drift was removed (2026-11) and the pages are gitignored.
`.githooks/post-commit` still refreshes the local query indexes in the background.
Regenerate the readable map on demand with `npm run docs:code`; refresh the query graphs
with `npm run graph:build -- --clean` after large renames/deletions; enable the hooks once
per clone with `npm run hooks:install`. See [`.githooks/README.md`](./.githooks/README.md).

---

## Cashfree Payments — Integration Skills

**Touching Cashfree code or config? Read
[`docs/CASHFREE_AGENT_SKILLS.md`](./docs/CASHFREE_AGENT_SKILLS.md) first** — mandatory
workflow (App ID ask, telemetry cid, eligible payment modes, validation / go-live gates)
plus the map to `.agent/skills/cashfree-skills/*/SKILL.md`. Skip entirely for tasks that
don't touch Cashfree.
