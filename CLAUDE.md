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

Telemetry has **two conveyances and one vocabulary**: fleet-local runs a three-Deployment
`otel-system` stack (collector + Jaeger + a hand-written Prometheus); GKE runs
`deploy/gcp/terraform-observability` (OTel collector, kube-prometheus-stack with Grafana as
code, Tempo, Loki, optional agentevals judge) on a dedicated tainted pool. **Metric names
are the shared contract — never invent one in a panel or a rule.**
[`docs/OBSERVABILITY_LOCAL_TO_GKE.md`](./docs/OBSERVABILITY_LOCAL_TO_GKE.md) is the parity
map and open-gap list; [`docs/SUBSTRATE_METRICS.md`](./docs/SUBSTRATE_METRICS.md) §4 is the
pushed-vs-scraped label rule (`exported_job` versus `service_name`).

## 3. Egress isolation — hard invariants

Agents (the orchestrator and the substrate actors it dispatches) must never hold a raw
third-party credential (GitHub / Linear / LLM): model-generated code could read
`process.env` and exfiltrate it. An **egress proxy sidecar** (`services/proxy`) runs
co-located with each agent runtime (Cloud Run multi-container, shared loopback) and
injects the real credential on every outbound call.

- **Boundary.** `EGRESS_PROXY_URL` is set on every deployed agent workload — NOT the
  gateway. When set, `packages/shared/src/config.js` points every provider base URL at
  `${EGRESS_PROXY_URL}<prefix>` (`packages/shared/src/egress.js` is the canonical
  prefix→upstream map) and the agent sends a **sentinel** token; the sidecar strips it and
  injects the real credential. Unset is supported only for the trusted local
  direct-development profile; cloud provisioning fails closed without the sidecar.
- **One resolution path.** The settings service is the single secret source. Customer keys
  are per-organization and encrypted (GCP KMS envelope, `services/settings/app/crypto/`,
  vault doc `organizations/{org_id}/secrets/vault`); platform-**managed** keys are mounted
  on the settings service (`managed_provider_secrets`) and returned by the SAME resolver. A
  per-org managed-vs-customer selection picks which. The proxy resolves both S2S:
  `GET /internal/s2s/orgs/{org_id}/secrets` (per-tenant) or `/internal/s2s/managed-secrets`
  (shared stack), `X-Internal-Token`-gated. `store.js` `SECRET_ENV` is only the managed path
  for the **non-proxied gateway** + local dev — keep it aligned with settings `MANAGED_ENV`.
  The proxy has no `MANAGED_ENV`: it forbids provider-key env fallback.
- **Never add a provider secret to an agent container's env.** The runtime provisioner
  clones ALL containers, so a sidecar on the shared service propagates to per-tenant stacks
  (`packages/shared/src/provisioning/containers.js`).
- **Two egress boundaries** ([`GLOSSARY.md`](./GLOSSARY.md) is canonical): the sidecar
  above, and **actor egress** — the substrate's own gateway, which reads per-org Secrets
  from the `substrate-credentials` namespace and substitutes outside the gVisor sandbox
  (`syncSubstrateSecrets`, `packages/shared-core/src/agent/substrate-runner.js`; RBAC in
  `deploy/gcp/terraform-substrate-gke/substrate.tf`). Both exist; neither is a copy of the
  other, and neither may be treated as the other's fallback. After the agentgateway seam
  (`/agentgw` in `packages/shared-core/src/egress.js`, upstream `agentgateway.tf`) the sidecar
  resolves only the org's
  *gateway virtual key*; the provider key moves behind the model gateway.

  | Workload | Holds |
  |---|---|
  | agent / actor container | the sentinel only — unchanged |
  | egress proxy sidecar | the org's agentgateway (or LiteLLM) virtual key; provider keys it injects today |
  | agentgateway | the provider key (managed: LiteLLM master; customer: per-org Secret) |
  | actor egress (atenet-egress) | registry-pull + clone creds; `openrouter-api-key` retires once actor LLM egress is gateway-fronted |

  Never write a *fifth* place for a key: a credential in both `substrate-credentials` and
  the vault has two rotation paths and one audit gap.
- **The Substrate ingress front is an internal VIP, not a public IP.**
  `substrate.tf:341-388` reserves `substrate-ip-internal` (`address_type = "INTERNAL"`,
  `SHARED_LOADBALANCER_VIP`, host 21 of the front carve) and pins it through
  `EnvoyProxy.substrate-proxy-config` (`substrate.tf:457-500`), so `envoy-<ns>-<gateway>-<hash>`
  showing a `10.10.0.21`-style `INTERNAL-IP` is intent, not drift; `substrate_front_internal`
  (default **true**) selects it, and `substrate-ip` (the old EXTERNAL address) is only the
  rollback branch. Nothing outside the VPC dials it: the actor data plane has one call site
  (`dispatchActorPrompt`, `packages/shared-core/src/agent/substrate-runner.js:159`), no
  browser and no actor resolves it. Both consequences are load-bearing: the certificate can
  no longer be HTTP-01 (the port-80 listener is gone, and with it the parentRef that would
  break the *agentgateway* cert — `local.acme_solver_parent_refs`), and there is no
  replacement issuer this root may use — DNS-01 needs a Cloud DNS zone and **this root
  manages no Cloud DNS for the front**. So the internal branch creates no `Certificate` at
  all: the hostname's DNS answer and TLS Secret `substrate-server-external-tls` in
  `ate-system` are the operator's, and `substrate_front_dns_tls_ready` (default **false**)
  asserts both are in place before the external address is released. Renewal is manual; the
  existing Let's Encrypt Secret has no `ownerReferences`, so it survives the `Certificate`
  destroy and expires on its own date. Every Cloud Run caller of `SUBSTRATE_URL` must join
  the VPC (orchestrator, provisioner, admin — `substrate_vpc_egress_enabled` in the app
  root). The address fields are immutable: converting back is destroy-and-create, never an
  in-place edit. Design, manual prerequisites, rollback:
  [`docs/SUBSTRATE_INTERNAL_FRONT.md`](./docs/SUBSTRATE_INTERNAL_FRONT.md).
- **Egress decision records.** The sidecar writes exactly one structured line per request —
  `{prefix, upstreamHost, orgId, decision, statusClass, latencyMs, method}` in
  `services/proxy/src/proxy.js` — and that line is what `fleet_egress_cred_unavailable` /
  `fleet_egress_no_route` count (`deploy/gcp/terraform/observability.tf`, gated on
  `LOG_FORMAT=json` in `local.common_env`). `DECISION_SEVERITY`, the Terraform filters and
  `deploy/gcp/observability-config.test.js` are ONE contract: a decision added in code with
  no metric is unmonitored; a metric naming a decision the code never records alerts on
  nothing. Never put a header value, the sentinel, a resolved credential, a body or a full
  query string in that record — the unmatched path is attacker-selected, which is why
  `prefix` is sanitised and truncated rather than echoed.
- **Substrate env is a capability, not a URL.** `deploy/gcp/terraform/substrate.tf` renders
  the `SUBSTRATE_*` map and decides who receives it: orchestrator (control plane + the
  actor-callback pair) and provisioner (control plane only); every other workload gets
  none. A per-tenant stack can hand its job runners the control-plane address because
  `SUBSTRATE_ALLOWED_ATESPACES` pins it to one nameable space and its in-cluster Role
  reaches only that namespace, whereas the shared stack's identity spans tenants — there
  the address turns model-generated code into a caller that can create, assign and delete
  actors in someone else's atespace. `SUBSTRATE_TOKEN` stays out of the plaintext maps for
  the same reason provider keys do: an agent `env` would print it. Existence is
  `local.tenant_jobs_on = anytrue([provisioning_enabled, provisioner_enabled, environment_init_enabled])`
  (topic, subscription, provisioner service), while `run.admin` / `pubsub.admin` /
  `cloudscheduler.admin` / `serviceAccountUser` stay behind `local.provisioning_on`, so
  "initialize my environment at login" never acquires the ability to stand up tenant
  stacks; `PROVISIONING_ENABLED` forwards the variable rather than asserting its own
  existence. The actor callback opens only when `substrate_actor_member` names a
  `serviceAccount:` or `principal://` identity: `substrate.tf` gates the four
  `SUBSTRATE_ACTOR_*` names on it and `iam.tf` creates the matching `run.invoker` binding
  from the same variable, because an env without the binding is a refused call and a
  binding without the env is an open prompt endpoint. `deploy/gcp/substrate-env.test.js`
  holds both halves (emitted env names vs the ones `process.env` reads — a mismatch in
  either direction is silent) plus the rendered shape of each gate.
- **SDK runtimes + Langfuse.** With `EGRESS_PROXY_URL` present, deep-agent, native SDK
  runtimes (codex-sdk / claude-agent-sdk / antigravity) and the Langfuse OTLP trace sink
  (`/langfuse` route, `basic-pair` auth from `langfusePublicKey` + `langfuseSecretKey`) are
  all proxied. There is no deployed direct-egress opt-out. Langfuse replaced LangSmith:
  nothing writes LangSmith traces, and Analytics reads `GET /api/public/v2/observations`
  (the legacy `/api/public/traces|observations|metrics` return `410` for this org). Never
  put the pair in `OTEL_EXPORTER_OTLP_HEADERS` — a model-run `env` would print it; the span
  processor holds it in-process only. **GKE has both halves:** fleet-local self-hosts v3 in
  kind, and `deploy/gcp/terraform-observability/langfuse.tf` can self-host the same chart on
  the observability pool in the `langfuse` namespace (`langfuse_enabled`, default false — so
  hosted stays what a deployment gets unless an operator turns it on and repoints
  `langfuse_base_url` at that root's `langfuse_public_base_url`). Reused-store rules:
  `docs/LANGFUSE_LOCAL_TO_GKE.md` §5. The address is ClusterIP-only by construction (an
  in-cluster consumer dials it, a Cloud Run one cannot), which is why the hosted path stays
  the edge's default. Two consumers share the base URL — the agent's OTLP sink
  (`CONFIG.LANGFUSE.url`, the proxied `/langfuse`, `Basic` built in-process) and Analytics'
  REST reads (`Authorization: Basic`) — and conflating them is how an operator hunts a
  missing trace in the wrong place. The pair has ONE Secret Manager home
  (`langfuse-public-key` / `langfuse-secret-key`, created and seeded by `deploy/gcp/terraform`'s
  `extra_secret_ids`): `terraform-litellm` *reads* them and must not declare a container of
  its own, and `terraform-observability` MIRRORS both halves into its `langfuse-stores`
  Secret **by name** — never by a `data` read, because a value in state is the rule that
  root keeps. Trace dimensions are root-stack inputs: `langfuse_environment`,
  `langfuse_service_name` (the OTel `service.name`, one value per deployment),
  `langfuse_base_url` and `langfuse_project_id`, the last two emitted only when set because
  the consumer falls back on absence. In `terraform-litellm`, `var.langfuse_host` has **no
  default and no in-cluster fallback**: `langfuse_logger` swallows a failed export, so a
  guessed address meant healthy probes and zero traces. Parity:
  [`docs/LANGFUSE_LOCAL_TO_GKE.md`](./docs/LANGFUSE_LOCAL_TO_GKE.md); invariants:
  `deploy/gcp/langfuse-cloud.test.js`.
- **Gateway stream tokens.** Deployed gateways receive only the HTTPS
  `STREAM_TOKEN_SERVICE_URL`. A standalone, IAM-gated Cloud Run broker runs under its own
  service account, is the only workload allowed to read `STREAM_TOKEN_SECRET`, and exposes
  only mint/verify RPCs. Local development uses the same broker entrypoint over loopback;
  `STREAM_TOKEN_PROXY_URL` remains a temporary rollback compatibility input only.
- **LLM gateway flag — only `langsmith` is live.** `CONFIG.LLM_GATEWAY_MODES`
  (`packages/shared-core/src/config.js`) holds one entry today: the `litellm` app-side mode
  was removed (PR #406), so `normalizeLlmGatewayMode('litellm')` returns `''` and such a run
  goes direct; nothing sets `LITELLM_GATEWAY_ENABLED` any more (the string survives only in
  this file and `docs/DEAD_CODE_AUDIT.md`). The sidecar half is gone too — **no `/litellm`
  prefix** and no `LITELLM_PROXY_UPSTREAM` (removed 2026-12;
  `deploy/gcp/kagent-litellm-tenant.test.js:115-123` asserts a Cloud Run spec must not name
  it). What remains real about LiteLLM is a **deployment**, not a feature flag: the
  fleet-local per-tenant stack (`LITELLM_URL` is the model endpoint the kagent ModelConfigs
  dial, `fleet-local/deploy/charts/kagent-tenant/values.yaml:63-71`, governed by
  `scripts/30-litellm.sh`) and the same chart at the same version on GKE
  (`deploy/gcp/terraform-litellm`, `fleet-local`-parity values, reconciled by the
  `litellm_reconcile` CI job) — producer of `litellm.litellm.svc.cluster.local:4000` and
  owner of `shared-stores/fleet-postgres`, the one Postgres both LiteLLM and FlexPrice boot
  against (`terraform-flexprice` runs `postgres.external.enabled: true` and reads
  `fleet-postgres-password`). Neither is this flag and neither reads
  `X-AI-Fleet-Llm-Gateway`. Parity map + gaps: `docs/LITELLM_LOCAL_TO_GKE.md`. It does
  carry one in-proxy content control — the chat topic guardrail
  (`fleet-local/deploy/litellm/topic_guardrail.py`, `TOPIC_GUARDRAIL_*`, ships disabled and
  in shadow; an `envVars` change needs the immutable `litellm-migrations` Job cleared —
  `fleet-local/docs/TROUBLESHOOTING.md` T-26). Re-enabling a `litellm` mode means
  re-adding the enum entry, the gate, the sidecar route and the vault key.
  `langsmith` → `/llmgw` → `gateway.smith.langchain.com` (Bearer `langsmithGatewayApiKey`,
  per-org spend/rate caps keyed on the proxy-stamped `x-fleet-org-id`); server gate
  `LLM_GATEWAY_ENABLED=true`, else the header is dropped at ingestion. The flag threads on
  the org/project context channel: `request-context.js` → Pub/Sub message field /
  `PipelineStart.request.llmGateway` → coder stage env `LLM_GATEWAY_FLAG` → merged into the
  `settings` passed to `resolveLlm`, which emits a `gateway: '<mode>'` descriptor.
  `wireModelId()` prefixes `provider/model` ON THE WIRE only, and only for langsmith
  (LiteLLM matches `model_name` verbatim, so its entries must equal the BARE model id);
  `llm.model` stays bare for policy + snapshots — the flag changes ROUTING only, never
  model selection. Unflagged traffic is byte-identical. Scope: deepagent /
  claude-agent-sdk / codex-sdk (`api` shape — no ChatGPT backend surface at either
  gateway); antigravity + local providers stay direct. Setup: `docs/LLM_GATEWAY.md`. The
  mode list lives in ONE place — validate and thread with `normalizeLlmGatewayMode()` /
  `llmGatewayMode()`, never a re-spelled `=== 'langsmith'`. Keep the THREE secret maps
  aligned when adding provider keys: settings `MANAGED_ENV` (platform-managed only), store
  `SECRET_ENV` (local/non-proxied overlay, a superset), vault `SECRET_KEYS` +
  `CUSTOMER_ONLY_SECRET_KEYS`.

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
