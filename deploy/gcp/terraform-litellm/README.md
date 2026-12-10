# `terraform-litellm` — the LiteLLM gateway, and the Postgres both gateways and billing share

This root installs the LiteLLM proxy on GKE. It exists because, until it did,
**there was no LiteLLM on GKE at all**: the fleet-local (kind) profile runs a real
proxy (`fleet-local/scripts/setup/s03-litellm.sh`, governed by
`fleet-local/scripts/30-litellm.sh`), and every consumer already dials
`http://litellm.litellm.svc.cluster.local:4000/v1`
([`fleet-local/deploy/charts/kagent-tenant/values.yaml`](../../../fleet-local/deploy/charts/kagent-tenant/values.yaml))
— on the cloud stack that address resolved to nothing, so `agentgateway.tf`'s
LLM upstream, the kagent ModelConfigs and the per-tenant cost margins all
pointed at an empty DNS name. `docs/LITELLM_LOCAL_TO_GKE.md` is the
step-by-step parity map; this file is what the root is and what it deliberately
does *not* do.

Like `../terraform-flexprice`, this root does not create the cluster. It reads
`substrate-multitenant` (`../terraform-substrate-gke`) with a data source and
installs into it.

## It also owns the database FlexPrice boots against

That is the second half of the title, and the reason this root is not just a
`helm_release`. FlexPrice's metadata store, Temporal's schemas and LiteLLM's
spend log are now **one Postgres**:

```
              shared-stores / fleet-postgres   (this root: stores.tf)
                          │
        ┌─────────────────┴──────────────────┐
        │                                    │
  flexprice DB + temporal DB          litellm DB
  (../terraform-flexprice)            (this root's migration hook)
```

The alternative — letting the flexprice chart keep rendering its own
`flexprice-postgres` StatefulSet inside the `flexprice` namespace — was rejected
because that namespace belongs to a different root with a different lifecycle: a
`terraform destroy` of `terraform-flexprice`, or a re-install of its infra
release, would take the LiteLLM spend tables down with it. **The namespace is the
ownership boundary**, so the database sits in `shared-stores` and both roots
reach it by FQDN. Concretely:

* `var.postgres_host` in `../terraform-flexprice` defaults to exactly
  `shared_postgres_host` output here, and
  [`deploy/gcp/litellm-infra.test.js`](../litellm-infra.test.js) compares the two
  source strings — a plan of one root cannot see the other.
* `values/base.yaml` there sets `postgres.external.enabled = true`, which makes
  `templates/infra/postgres.yaml` render nothing. The chart's `flexprice.postgresHost`
  helper prefers `.Values.env.FLEXPRICE_POSTGRES_HOST`, so the host is injected
  from `var.postgres_host` into **all three** releases rather than written into
  the values file: one address, one source.
* `flexprice-postgres-password` in Secret Manager is **retired**. One database has
  one password container, `fleet-postgres-password`, created and IAM-granted here;
  the flexprice CI job reads it to fill the `postgres-password` key of
  `flexprice-secrets` (the Kubernetes Secret name the chart's templates reference
  literally). Rotation is one edit, not two.

Apply **this root first**. `flexprice_reconcile` now `needs: litellm_reconcile`
and its verify step hard-fails if `shared-stores/fleet-postgres` is missing.

## What is installed

One release, one hand-rolled store, two Jobs, one ConfigMap:

| Object | Kind | Why it is this shape |
|---|---|---|
| `litellm` | `helm_release` of `oci://ghcr.io/berriai/litellm-helm` `1.109.1` | the proxy Deployment + `svc/litellm:4000` (ClusterIP) + the migration hook |
| `fleet-postgres` | `kubectl_manifest` StatefulSet + Service (`shared-stores`) | two consumers in two roots means it cannot be either chart's subchart — see [`stores.tf`](./stores.tf)'s header |
| `fleet-retained` | `kubernetes_storage_class_v1` | Terraform-owned here (no chart renders it), unlike the flexprice root where the chart does |
| `litellm-db-init-<hash>` | `kubectl_manifest` Job (`shared-stores`) | creates the `litellm` **database** — initdb only makes `POSTGRES_DB=flexprice`, so without this the migration hook fails on `database "litellm" does not exist` while the pod looks healthy |
| `litellm-callback` | `kubectl_manifest` ConfigMap (`litellm`) | the `/callbacks` directory the proxy imports at boot, rendered from the repo's own files |
| `litellm-pool` | `google_container_node_pool` | dedicated, tainted `fleet.dev/dedicated=litellm:NoSchedule` |

**One release, not flexprice's three.** That root splits because its migration Job
is a pre-install hook that waits on a Postgres Service created by the same
install. Here the database is a separate object that is created and waited on
*before* the release, so there is nothing left to deadlock on and one release
keeps `helm list` readable.

**Nothing is staged.** The flexprice root installs a *derived* chart because its
templates are patched. litellm-helm needs no template edits: the two local
deviations from upstream defaults are both values-driven — probe windows
(`startupProbe.*`) and placement (`nodeSelector`/`tolerations`). Cloud and local
therefore render the same templates at the same pinned version, and
`deploy/gcp/litellm-infra.test.js` asserts the chart version equals the literal
`s03-litellm.sh` installs.

## Values: one file, not a base plus a patch

Fleet-local applies `values-base.yaml` and then a `values-patch.yaml` with
`--reuse-values` once Langfuse exists (step 5 of s03). A Terraform
`helm_release` is one apply, so `values/litellm/base.yaml` is the **merged**
result — one file to read, no ordering to remember. The test named above diffs it
against the merge of the two local files and requires every divergence to appear
in a documented allowlist with a reason. Today they are eight keys, which come to
six decisions:

| Key | Local | Cloud | Reason |
|---|---|---|---|
| `image.tag` | `lts` | from `var.image_tag` | the mirror step passes a content-derived tag |
| `db.endpoint` | `flexprice-postgresql.flexprice…` | `fleet-postgres.shared-stores…` | the shared database |
| `envVars.REDIS_HOST` | `flexprice-redis-master…` | `flexprice-redis.flexprice…` | kind's Redis is a master/replica chart; the GKE flexprice root renders a plain Service (the same alias `s03-litellm.sh` applies) |
| `startupProbe.failureThreshold` | `90` | `30` | 90 was kind's slow-disk answer (fleet-local T-25). On pd-ssd a proxy needing 450s to become ready is broken, and masking that is worse than the restart it would have caused |
| `environmentSecrets` + `callbacks` | langfuse in both | both absent by default, both added together by `var.langfuse_enabled` | this root does not install Langfuse. When enabled it appends the `langfuse` callback (both lists are complete, never overlaid) and mounts `litellm-langfuse-keys` from the root stack's pair, with `LANGFUSE_HOST` from `var.langfuse_host` — required, no in-cluster fallback (APPLY.md §5) |
| `migrationJob.enabled` + `ttlSecondsAfterFinished` | implicit chart defaults | pinned | APPLY.md §4 depends on the TTL: a default is not a contract |

## The image: pinned on the artifact, because the chart has nowhere to put a digest

`templates/deployment.yaml` renders
`{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}`
and the chart exposes **no `image.digest` key**. So pinning cannot happen in
values; it happens in the registry. `litellm_reconcile` resolves the upstream tag
to its manifest-list digest, re-publishes those exact bytes into Artifact
Registry under `ci-<digest12>`, and plans with that tag. A re-apply of the same
run cannot move the binary. Two consequences an operator should know:

* the mirrored repository must exist before the apply — the job targets
  `google_artifact_registry_repository.litellm_app` for exactly that reason;
* a plan by hand (no mirror) renders `:lts` against an AR path that does not
  exist yet. That is expected and is why the plan step is worth reading
  (`APPLY.md` §3).

## Exposure: ClusterIP only

There is no Ingress, no Gateway, no Certificate and no static IP here, and
`deploy/gcp/litellm-infra.test.js` refuses any of them. Reach the proxy through
the existing seam: `../terraform-substrate-gke/agentgateway.tf`'s
`agentgateway_llm_upstream_host`, which takes the bare host
`litellm.litellm.svc.cluster.local`. A second, publicly reachable LLM endpoint
would be a second billing surface nobody is watching, and the egress boundary in
`CLAUDE.md` depends on the gateway knowing exactly one LLM target.

## Secrets

Terraform declares Secret *names* only — never values, never versions (same rule
as `../terraform-flexprice/secrets.tf`: anything with `container.admin` can read
state). Three Secret Manager containers owned here, plus the two the root stack owns,
mirrored into five Kubernetes Secrets by CI:

| Container | Kubernetes Secret | Key(s) |
|---|---|---|
| `fleet-postgres-password` | `shared-postgres-credentials` (`shared-stores`), `litellm-postgres` (`litellm`), and `flexprice-secrets.postgres-password` (flexprice's CI job) | `postgres-password` / `username`+`password` |
| `litellm-masterkey` | `litellm-masterkey` | `masterkey` |
| `litellm-fleet-secrets` | `litellm-fleet-secrets` | `OPENROUTER_API_KEY`, `FLEXPRICE_API_KEY`, `FLEXPRICE_API_URL`, `FLEXPRICE_ENVIRONMENT_ID`, `LITELLM_SALT_KEY` |
| `langfuse-public-key` / `langfuse-secret-key` — created and seeded by `../terraform`, read here | `litellm-langfuse-keys` | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`; only when `langfuse_enabled`, and `LANGFUSE_HOST` comes through `envVars`, not the Secret |

Three things that are missing **on purpose**:

* `LITELLM_SALT_KEY` lives in `litellm-fleet-secrets` and nowhere else. It is the
  key per-tenant BYOK credentials are sealed with; writing it to the egress proxy
  or to `substrate-credentials` as well means three rotation paths for one sealing
  key.
* There is no cloud container for the OpenRouter **management** key. Locally it
  sits in `litellm-fleet-admin`, which `s03-litellm.sh` creates empty and the
  control plane reads through the API rather than the pod env. The runtime
  provisioner clones every container, so a key that can mint inference keys must
  not land next to model-generated code — and `environmentSecrets` therefore
  never lists it.
* Nothing reads Secret Manager at runtime, so there is no Workload Identity
  binding here (`iam.tf` grants only Artifact Registry read to the node SA).

## PodSecurity and the pool

Both namespaces enforce `baseline` and only *audit* `restricted`: the postgres
pod runs as uid 999 and its entrypoint needs `CHOWN` on a freshly provisioned
volume, which `restricted` refuses. `runAsNonRoot` is still exercised on the one
pod that can carry it cleanly (`litellm-db-init`).

`litellm-pool` is a **fifth always-on node** (`node_min_count` is validated `>= 1`
— a pool that can scale to zero leaves the shared database nowhere to schedule,
and FlexPrice stops with it). Its boot disk is `node_disk_type = "pd-standard"`,
declared rather than defaulted: the provider's default is pd-balanced, an SSD tier
that counts against a regional `SSD_TOTAL_GB` quota with no surge headroom, and a
config edit to a SURGE pool that cannot schedule its spare node never applies
(`node_pool.tf` records the 2026-12-11 failure). It is deliberately not one of the pools
`.github/workflows/substrate-cluster-power.yml` parks at 03:00; the same test
asserts that absence, because a parked pool holding the database takes billing
and inference down together. To retire the pool, change `fleet.dev/dedicated` in
**both** roots at once and let one node absorb both stacks.

## Layout

| File | Owns |
|---|---|
| `versions.tf` | provider constraints, GCS backend (`prefix = substrate/litellm`) |
| `main.tf` | cluster data source, three providers, labels, placement, image ref |
| `variables.tf` | every input, each with the consequence of changing it |
| `namespaces.tf` | `litellm` + `shared-stores`, PodSecurity posture |
| `node_pool.tf` | the dedicated pool and its taint |
| `stores.tf` | StorageClass, `fleet-postgres` Service + StatefulSet, the `litellm` database Job |
| `callbacks.tf` | `ConfigMap/litellm-callback`, mirroring `fleet-local/deploy/litellm/callback-files.sh` |
| `helm.tf` | the `litellm` release and its overlay (placement, callback digest, migration hook, langfuse) |
| `secrets.tf` | the four Secret Manager containers + CI writer grants |
| `registry.tf` | Artifact Registry repo for the mirrored image, enabled APIs |
| `iam.tf` | node SA → Artifact Registry reader (and the absence of anything more) |
| `outputs.tf` | the addresses the other two roots paste in |
| `terraform.tfvars.example` | the defaults an operator copies, pinned against `variables.tf` by the suite above |

Commands, from this directory:

```bash
terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=substrate/litellm"
terraform plan  -var="project_id=<project>" -var="zone=asia-south1-a"
terraform validate && terraform fmt -check -recursive
node --test ../../litellm-infra.test.js      # from deploy/gcp/
```

Step-by-step, including the seed list and the destroy limits: [`APPLY.md`](./APPLY.md).
